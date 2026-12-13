import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configureClient } from "../../src/api/http";
import { handle } from "../../src/mcp/server";
import { startFake, type FakeOptions } from "../parity/fake";
import { SEED, P1, WS } from "../parity/scenarios";
import { THIS_BUILD } from "../parity/run";

const TOKEN = "t".repeat(40);
let fake: ReturnType<typeof startFake> | undefined;

const useFake = (opts: FakeOptions = {}, seed = SEED) => {
  fake = startFake(seed, opts);
  configureClient({ baseUrl: fake.url, apiKey: "test-key" });
  return fake;
};
afterEach(() => {
  fake?.stop();
  fake = undefined;
});

const post = (body: unknown, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }, path = "/mcp") =>
  handle(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    TOKEN,
  );

const rpc = async (method: string, params?: unknown) => {
  const res = await post({ jsonrpc: "2.0", id: 7, method, params });
  expect(res.status).toBe(200);
  return (await res.json()) as { id: number; result?: any; error?: { code: number; message: string } };
};

const call = async (name: string, args: unknown) => {
  const result = (await rpc("tools/call", { name, arguments: args })).result;
  expect(result.content[0].type).toBe("text");
  return result as { isError: boolean; content: { type: string; text: string }[] };
};
const value = (result: { content: { text: string }[] }) => JSON.parse(result.content[0]!.text);
const writes = () =>
  fake!.requests.filter((r) => r.method !== "GET").map((r) => `${r.method} ${r.path} ${JSON.stringify(r.body)}`);

const listWorkspacesCall = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_workspaces" } };

test("a request without the token, or with another one of the same length, reaches nothing", async () => {
  useFake();
  const wrong = `${"u".repeat(39)}t`;
  for (const authorization of [undefined, `Bearer ${wrong}`, `Bearer ${TOKEN}x`, TOKEN, `Basic ${TOKEN}`]) {
    const res = await post(listWorkspacesCall, authorization === undefined ? {} : { authorization });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
  }
  const browser = await post(listWorkspacesCall, { authorization: `Bearer ${TOKEN}`, origin: "https://evil.example" });
  expect(browser.status).toBe(403);
  const elsewhere = await post(listWorkspacesCall, { authorization: `Bearer ${TOKEN}` }, "/other");
  expect(elsewhere.status).toBe(404);
  const get = await handle(
    new Request("http://localhost/mcp", { headers: { authorization: `Bearer ${TOKEN}` } }),
    TOKEN,
  );
  expect([get.status, get.headers.get("allow")]).toEqual([405, "POST"]);
  expect(fake!.requests.length).toBe(0);
});

test("the idle timeout is lifted for a request with the token and kept for one without", async () => {
  useFake();
  const lifted: [Request, number][] = [];
  const server = { timeout: (req: Request, seconds: number) => void lifted.push([req, seconds]) };
  const ping = (authorization: string) =>
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: { authorization },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
  const refused = await handle(ping("Bearer wrong"), TOKEN, server);
  expect([refused.status, lifted.length]).toEqual([401, 0]);
  const req = ping(`Bearer ${TOKEN}`);
  expect((await handle(req, TOKEN, server)).status).toBe(200);
  expect(lifted).toEqual([[req, 0]]);
});

test("the bearer scheme is matched in any case", async () => {
  useFake();
  const res = await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { authorization: `bearer ${TOKEN}` });
  expect(await res.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
});

test("initialize answers the client's protocol version when supported, and the newest otherwise", async () => {
  const known = await rpc("initialize", { protocolVersion: "2025-06-18" });
  expect(known.id).toBe(7);
  expect(known.result.protocolVersion).toBe("2025-06-18");
  expect(known.result.capabilities).toEqual({ tools: {} });
  // 2025-03-26 allowed batches, which are refused, so it is not offered.
  expect((await rpc("initialize", { protocolVersion: "2025-03-26" })).result.protocolVersion).toBe("2025-11-25");
  const unsupported = await post(
    { jsonrpc: "2.0", id: 1, method: "ping" },
    { authorization: `Bearer ${TOKEN}`, "mcp-protocol-version": "2025-03-26" },
  );
  expect(unsupported.status).toBe(400);
  const supported = await post(
    { jsonrpc: "2.0", id: 1, method: "ping" },
    { authorization: `Bearer ${TOKEN}`, "mcp-protocol-version": "2025-06-18" },
  );
  expect(supported.status).toBe(200);
});

test("notifications and client responses are acknowledged, and malformed messages are refused", async () => {
  expect((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
  expect((await post({ jsonrpc: "2.0", id: 3, result: {} })).status).toBe(202);
  const refused = async (body: unknown, code: number) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(code);
  };
  await refused("{not json", -32700);
  await refused([{ jsonrpc: "2.0", id: 1, method: "ping" }], -32600);
  await refused({ jsonrpc: "2.0", id: 1 }, -32600);
  await refused({ jsonrpc: "2.0", id: null, method: "ping" }, -32600);
  await refused({ jsonrpc: "2.0", id: { a: 1 }, method: "ping" }, -32600);
  await refused({ jsonrpc: "2.0", id: 1, method: 5 }, -32600);
  await refused({ id: 1, method: "ping" }, -32600);
  expect((await rpc("resources/list")).error?.code).toBe(-32601);
  expect((await rpc("tools/call", { name: "toString", arguments: {} })).error?.code).toBe(-32602);
});

test("tools/list names every tool with a flat object schema and says which only read", async () => {
  const { tools } = (await rpc("tools/list")).result;
  expect(tools.map((t: { name: string }) => t.name)).toEqual([
    "list_workspaces",
    "list_members",
    "list_projects",
    "list_columns",
    "list_tasks",
    "get_task",
    "create_task",
    "update_task",
    "list_comments",
    "add_comment",
    "search",
    "list_labels",
    "attach_label",
    "link_tasks",
  ]);
  for (const t of tools) {
    expect(t.inputSchema.type).toBe("object");
    expect(t.inputSchema.anyOf).toBeUndefined();
    expect(t.inputSchema.properties).toBeDefined();
  }
  const reads = tools.filter((t: any) => t.annotations.readOnlyHint).map((t: { name: string }) => t.name);
  expect(reads).toEqual([
    "list_workspaces",
    "list_members",
    "list_projects",
    "list_columns",
    "list_tasks",
    "get_task",
    "list_comments",
    "search",
    "list_labels",
  ]);
  const create = tools.find((t: { name: string }) => t.name === "create_task");
  expect(create.inputSchema.required).toEqual(["projectId", "title"]);
  expect(create.inputSchema.additionalProperties).toBe(false);
});

test("read tools answer what the API returned", async () => {
  useFake();
  expect(value(await call("list_workspaces", {})).map((w: { name: string }) => w.name)).toEqual(["Main", "Other"]);
  expect(value(await call("list_projects", { workspaceId: WS })).map((p: { id: string }) => p.id)).toContain(P1);
  expect(fake!.requests.at(-1)!.path).toBe("/project");
  await call("list_members", { workspaceId: WS });
  expect(fake!.requests.at(-1)!.path).toBe(`/workspace/${WS}/members`);
  expect(value(await call("list_columns", { projectId: P1 })).map((c: { slug: string }) => c.slug)).toContain(
    "in-progress",
  );
  const urgent = value(await call("list_tasks", { projectId: P1, priority: "high" }));
  expect(urgent.map((t: { title: string }) => t.title)).toEqual(["Write the parser"]);
  expect(value(await call("get_task", { taskId: "task-a2" })).title).toBe("Ship it");
  expect(value(await call("list_comments", { taskId: "task-a1" })).length).toBeGreaterThan(0);
  await call("search", { workspaceId: WS, query: "parser", projectId: P1 });
  const searched = fake!.requests.find((r) => r.path === "/search")!;
  expect(new URLSearchParams(searched.query).get("projectId")).toBe(P1);
});

test("get_task finds a task by project and number, and names the one it could not find", async () => {
  useFake();
  const parser = value(await call("list_tasks", { projectId: P1 })).find(
    (t: { title: string }) => t.title === "Write the parser",
  );
  const found = await call("get_task", { projectId: P1, number: parser.number });
  expect(value(found).description).toBe("multi\nline");
  const missing = await call("get_task", { projectId: P1, number: 999 });
  expect(missing.isError).toBe(true);
  expect(missing.content[0]!.text).toBe("no task ALP-999 in project proj-alpha");
});

test("arguments that do not fit the schema are refused without a request", async () => {
  useFake();
  const refusals = [
    ["create_task", {}],
    ["create_task", { projectId: P1, title: "  " }],
    ["create_task", { projectId: P1, title: "x", priority: "soon" }],
    ["create_task", { projectId: P1, title: "x", extra: 1 }],
    ["create_task", { projectId: P1, title: "x", dueDate: "2026-12-31" }],
    ["get_task", {}],
    ["get_task", { projectId: P1 }],
    ["get_task", { taskId: "task-a1", projectId: P1, number: 1 }],
    ["update_task", { taskId: "task-a1" }],
    ["list_tasks", { projectId: " " }],
  ] as const;
  for (const [name, args] of refusals) {
    const result = await call(name, args);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toStartWith("invalid arguments:");
  }
  expect(fake!.requests.length).toBe(0);
});

test("create_task, add_comment, attach_label and link_tasks send what they were given", async () => {
  useFake({}, { ...SEED, labels: [{ taskId: "task-a1", name: "bug" }] });
  const created = value(
    await call("create_task", {
      projectId: P1,
      title: "From the connector",
      priority: "low",
      dueDate: "2026-12-31T00:00:00Z",
    }),
  );
  expect([created.title, created.priority, created.status]).toEqual(["From the connector", "low", "to-do"]);
  expect(fake!.requests.at(-1)!.body).toMatchObject({ dueDate: "2026-12-31T00:00:00Z" });
  expect(value(await call("add_comment", { taskId: "task-a1", content: "seen" })).content).toBe("seen");
  const label = value(await call("list_labels", { workspaceId: WS }))[0];
  expect(label.name).toBe("bug");
  expect((await call("attach_label", { labelId: label.id, taskId: "task-a2" })).isError).toBe(false);
  const link = value(
    await call("link_tasks", { sourceTaskId: "task-a1", targetTaskId: "task-a2", relationType: "blocks" }),
  );
  expect([link.sourceTaskId, link.targetTaskId, link.relationType]).toEqual(["task-a1", "task-a2", "blocks"]);
  expect(writes().map((w) => w.split(" ").slice(0, 2).join(" "))).toEqual([
    `POST /task/${P1}`,
    "POST /comment/task-a1",
    `PUT /label/${label.id}/task`,
    "POST /task-relation",
  ]);
});

test("update_task writes every field it is given, status first, and nothing else", async () => {
  useFake();
  const result = await call("update_task", {
    taskId: "task-a1",
    assigneeId: "user-1",
    dueDate: "2026-12-31T00:00:00.000Z",
    priority: "low",
    description: "new body",
    title: "Renamed",
    status: "done",
  });
  expect(result.isError).toBe(false);
  const task = value(result);
  expect([task.status, task.priority, task.title, task.description]).toEqual(["done", "low", "Renamed", "new body"]);
  expect([task.dueDate, task.assigneeId]).toEqual(["2026-12-31T00:00:00.000Z", "user-1"]);
  expect(writes().map((w) => w.split(" ")[1])).toEqual([
    "/task/status/task-a1",
    "/task/title/task-a1",
    "/task/description/task-a1",
    "/task/priority/task-a1",
    "/task/due-date/task-a1",
    "/task/assignee/task-a1",
  ]);
});

test("update_task that fails part-way says what was already written", async () => {
  useFake({ failOn: "^PUT /task/priority/" });
  const result = await call("update_task", { taskId: "task-a1", status: "done", title: "Renamed", priority: "low" });
  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toStartWith("priority: ");
  expect(result.content[0]!.text).toEndWith("(already written: status, title)");
  fake!.stop();
  useFake({ failOn: "^PUT /task/status/" });
  const first = await call("update_task", { taskId: "task-a1", status: "nowhere", title: "Renamed" });
  expect(first.content[0]!.text).toEndWith("(nothing was written)");
  expect(writes().map((w) => w.split(" ")[1])).toEqual(["/task/status/task-a1"]);
});

test("a failure from Kaneo is reported as a tool error, after the request was made", async () => {
  useFake({ failOn: "^GET /task/task-a1$" });
  const result = await call("get_task", { taskId: "task-a1" });
  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toContain("injected failure");
});

// The command itself, as a process: what it refuses before it listens, and
// that SIGTERM stops it cleanly.
const serve = async (env: Record<string, string>, ...args: string[]) => {
  const home = mkdtempSync(join(tmpdir(), "kaneo-mcp-"));
  const p = Bun.spawn([...THIS_BUILD, "mcp", "serve", ...args], {
    cwd: home,
    env: { PATH: process.env.PATH ?? "", HOME: home, XDG_CONFIG_HOME: join(home, ".config"), ...env },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  return { p, home };
};

test("serve refuses a short or spaced token and a bad port before listening", async () => {
  const f = useFake();
  const cases: [Record<string, string>, string[], string][] = [
    [{ KANEO_MCP_TOKEN: "x".repeat(31) }, [], "KANEO_MCP_TOKEN must be set"],
    [{ KANEO_MCP_TOKEN: `${"x".repeat(32)}\n` }, [], "KANEO_MCP_TOKEN must be set"],
    [{ KANEO_MCP_TOKEN: TOKEN }, ["--port", ""], 'invalid --port ""'],
    [{ KANEO_MCP_TOKEN: TOKEN }, ["--port", "65536"], 'invalid --port "65536"'],
  ];
  for (const [env, args, message] of cases) {
    const { p, home } = await serve({ KANEO_API_URL: f.url, KANEO_API_KEY: "test-key", ...env }, ...args);
    const [stderr, exit] = await Promise.all([new Response(p.stderr).text(), p.exited]);
    rmSync(home, { recursive: true, force: true });
    expect(exit).toBe(1);
    expect(stderr).toContain(message);
  }
  expect(f.requests.length).toBe(0);
});

test("serve fails to start when Kaneo refuses the key", async () => {
  const f = useFake({ failOn: "^GET /auth/organization/list$", failStatus: 401 });
  const { p, home } = await serve(
    { KANEO_API_URL: f.url, KANEO_API_KEY: "test-key", KANEO_MCP_TOKEN: TOKEN },
    "--port",
    "0",
  );
  const [exit] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  rmSync(home, { recursive: true, force: true });
  expect(exit).toBe(1);
});

test("serve answers on the port it reports and stops on SIGTERM", async () => {
  const f = useFake();
  const { p, home } = await serve(
    { KANEO_API_URL: f.url, KANEO_API_KEY: "test-key", KANEO_MCP_TOKEN: TOKEN },
    "--port",
    "0",
  );
  const stderr = p.stderr.getReader();
  let seen = "";
  while (!seen.includes("\n")) {
    const { value: chunk, done } = await stderr.read();
    if (done) break;
    seen += new TextDecoder().decode(chunk);
  }
  const url = /listening on (\S+)/.exec(seen)![1]!;
  expect(new URL(url).pathname).toBe("/mcp");
  const res = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  expect(res.status).toBe(200);
  const started = Date.now();
  p.kill("SIGTERM");
  // Drained in the background so a log line cannot fill the pipe and stall it.
  void (async () => {
    while (!(await stderr.read()).done);
  })();
  expect(await p.exited).toBe(0);
  expect(Date.now() - started).toBeLessThan(5000);
  rmSync(home, { recursive: true, force: true });
});

test("a tool call that takes longer than ten seconds is not timed out by the server", async () => {
  // Bun's idleTimeout defaults to 10 s and on Bun 1.4.0 cuts a request without a
  // body at 12 s; a POST with one was not cut at 40 s. A tool call is such a POST,
  // so this cannot fail on 1.4.0 without the server lifting the timeout. It holds
  // the 14 s wait, past that 12 s, across upgrades.
  const f = useFake({ rateLimitSkip: 1, rateLimitTimes: 1, rateLimitWaitMs: 14_000 });
  const { p, home } = await serve(
    { KANEO_API_URL: f.url, KANEO_API_KEY: "test-key", KANEO_MCP_TOKEN: TOKEN },
    "--port",
    "0",
  );
  const stderr = p.stderr.getReader();
  let seen = "";
  while (!seen.includes("\n")) {
    const { value: chunk, done } = await stderr.read();
    if (done) break;
    seen += new TextDecoder().decode(chunk);
  }
  const rest = (async () => {
    for (let r = await stderr.read(); !r.done; r = await stderr.read()) seen += new TextDecoder().decode(r.value);
  })();
  const url = /listening on (\S+)/.exec(seen)![1]!;
  const res = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(listWorkspacesCall),
  }).catch((e: unknown) => e);
  p.kill("SIGTERM");
  await Promise.all([p.exited, rest]);
  expect(seen).toContain("list_workspaces ok");
  expect(seen).not.toContain("timed out");
  expect(res).toBeInstanceOf(Response);
  rmSync(home, { recursive: true, force: true });
}, 60_000);
