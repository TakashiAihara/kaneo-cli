import { afterEach, beforeEach, expect, test } from "bun:test";
import { configureClient } from "../../src/api/http";
import { handle, TOOLS } from "../../src/mcp/server";
import { startFake } from "../parity/fake";
import { SEED, P1 } from "../parity/scenarios";

const TOKEN = "t".repeat(40);
let fake: ReturnType<typeof startFake>;

beforeEach(() => {
  fake = startFake(SEED);
  configureClient({ baseUrl: fake.url, apiKey: "test-key" });
});
afterEach(() => fake.stop());

const post = (body: unknown, auth: string | null = `Bearer ${TOKEN}`, path = "/mcp") =>
  handle(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(auth === null ? {} : { authorization: auth }) },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    TOKEN,
  );

const rpc = async (method: string, params?: unknown) => {
  const res = await post({ jsonrpc: "2.0", id: 7, method, params });
  expect(res.status).toBe(200);
  return (await res.json()) as { id: number; result?: any; error?: { code: number; message: string } };
};

const call = async (name: string, args: unknown) => (await rpc("tools/call", { name, arguments: args })).result;

test("a request without the token, or with another one, is refused before anything is read", async () => {
  expect((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, null)).status).toBe(401);
  expect((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, `Bearer ${TOKEN}x`)).status).toBe(401);
  expect((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, TOKEN)).status).toBe(401);
  expect((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, `Bearer ${TOKEN}`, "/other")).status).toBe(404);
  const get = await handle(
    new Request("http://localhost/mcp", { headers: { authorization: `Bearer ${TOKEN}` } }),
    TOKEN,
  );
  expect(get.status).toBe(405);
  expect(fake.requests.length).toBe(0);
});

test("initialize answers the client's protocol version when known, and the newest otherwise", async () => {
  const known = await rpc("initialize", { protocolVersion: "2025-03-26" });
  expect(known.id).toBe(7);
  expect(known.result.protocolVersion).toBe("2025-03-26");
  expect(known.result.capabilities).toEqual({ tools: {} });
  expect((await rpc("initialize", { protocolVersion: "1999-01-01" })).result.protocolVersion).toBe("2025-11-25");
});

test("notifications are acknowledged with 202, and malformed messages are refused", async () => {
  expect((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
  expect((await post("{not json")).status).toBe(400);
  expect((await post([{ jsonrpc: "2.0", id: 1, method: "ping" }])).status).toBe(400);
  expect((await rpc("resources/list")).error?.code).toBe(-32601);
  expect((await rpc("tools/call", { name: "toString", arguments: {} })).error?.code).toBe(-32602);
});

test("tools/list names every tool with an object input schema", async () => {
  const { tools } = (await rpc("tools/list")).result;
  expect(tools.map((t: { name: string }) => t.name)).toEqual(Object.keys(TOOLS));
  for (const t of tools) expect(t.inputSchema.type).toBe("object");
  const create = tools.find((t: { name: string }) => t.name === "create_task");
  expect(create.inputSchema.required).toEqual(["projectId", "title"]);
  expect(create.inputSchema.additionalProperties).toBe(false);
});

test("a tool call answers what the API returned, as JSON text", async () => {
  const result = await call("list_workspaces", {});
  expect(result.isError).toBe(false);
  expect(JSON.parse(result.content[0].text).map((w: { name: string }) => w.name)).toEqual(["Main", "Other"]);
});

test("get_task finds a task by project and number, and says so when there is none", async () => {
  const tasks = JSON.parse((await call("list_tasks", { projectId: P1 })).content[0].text);
  const parser = tasks.find((t: { title: string }) => t.title === "Write the parser");
  const found = await call("get_task", { projectId: P1, number: parser.number });
  expect(JSON.parse(found.content[0].text).description).toBe("multi\nline");
  const missing = await call("get_task", { projectId: P1, number: 999 });
  expect(missing.isError).toBe(true);
  expect(missing.content[0].text).toContain("-999 in project proj-alpha");
});

test("arguments that do not fit the schema are refused without a request", async () => {
  for (const args of [
    {},
    { projectId: P1, title: "  " },
    { projectId: P1, title: "x", priority: "soon" },
    { projectId: P1, title: "x", extra: 1 },
  ]) {
    const result = await call("create_task", args);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toStartWith("invalid arguments:");
  }
  expect((await call("update_task", { taskId: "task-a1" })).content[0].text).toContain("give at least one field");
  expect(fake.requests.length).toBe(0);
});

test("update_task writes only the fields it is given", async () => {
  const result = await call("update_task", { taskId: "task-a1", status: "done", priority: "low" });
  expect(result.isError).toBe(false);
  const task = JSON.parse(result.content[0].text);
  expect([task.status, task.priority, task.title]).toEqual(["done", "low", "Write the parser"]);
  const writes = fake.requests.filter((r) => r.method !== "GET").map((r) => r.path);
  expect(writes).toEqual(["/task/status/task-a1", "/task/priority/task-a1"]);
});

test("a failure from Kaneo is reported as a tool error, not a protocol one", async () => {
  const result = await call("get_task", { taskId: "no-such-task" });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).not.toBe("");
});
