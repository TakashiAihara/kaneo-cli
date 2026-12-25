import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFake } from "../parity/fake";
import { P1, SEED, WS } from "../parity/scenarios";

// A write the server has already done, whose reply carries a time that cannot be
// read. Each command must say that the write happened and what it left behind,
// because running it again repeats the write. Driven through the real CLI so the
// wiring of each command is under test, not just the helpers.

const INDEX = join(import.meta.dir, "../../src/index.ts");

let fake: ReturnType<typeof startFake>;
let proxy: ReturnType<typeof Bun.serve>;
let home: string;
let config: string;
let spoil = false;
// Spoils only the external-link reply, so a create can succeed before it.
let spoilLink = false;
let posts: string[] = [];
let deletes: string[] = [];

beforeEach(() => {
  fake = startFake(SEED);
  spoil = false;
  spoilLink = false;
  posts = [];
  deletes = [];
  proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      // The custom-field routes answer as a server that predates them does,
      // so the session writes these tests spoil are the marker posts they
      // were written for: a field value's reply carries no time to spoil.
      if (url.pathname.startsWith("/api/custom-field")) return new Response("404 Not Found", { status: 404 });
      const reply = await fetch(fake.url + url.pathname + url.search, {
        method: req.method,
        headers: req.headers,
        body: req.method === "GET" ? undefined : await req.text(),
      });
      const text = await reply.text();
      const link = req.method === "POST" && url.pathname.startsWith("/api/external-link/");
      const written =
        link ||
        (req.method === "POST" && (url.pathname.startsWith("/api/comment/") || url.pathname.startsWith("/api/task/")));
      if (written) posts.push(url.pathname);
      if (req.method === "DELETE") deletes.push(url.pathname);
      if (!(written && (link ? spoilLink : spoil)))
        return new Response(text, { status: reply.status, headers: reply.headers });
      return new Response(JSON.stringify({ ...JSON.parse(text), createdAt: "soon" }), {
        status: reply.status,
        headers: { "content-type": "application/json" },
      });
    },
  });
  home = mkdtempSync(join(tmpdir(), "kaneo-postwrite-test-"));
  config = join(home, "config");
  mkdirSync(join(config, "kaneo"), { recursive: true });
  writeFileSync(
    join(config, "kaneo", "config.json"),
    JSON.stringify({
      default_profile: "t",
      profiles: {
        t: { api_url: `http://127.0.0.1:${proxy.port}`, api_key: "test-key", workspace_id: WS, project_id: P1 },
      },
    }),
  );
});

afterEach(() => {
  proxy.stop(true);
  fake.stop();
  rmSync(home, { recursive: true, force: true });
});

// The config with project P1 requiring a link under the prefix.
const requireLinks = () => {
  const path = join(config, "kaneo", "config.json");
  const current = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...current, required_links: { [P1]: "https://app.clickup.com/t/" } }));
};

const kaneo = async (...args: string[]) => {
  const p = Bun.spawn(["bun", INDEX, ...args], {
    cwd: home,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      XDG_CONFIG_HOME: config,
      CLAUDE_CODE_SESSION_ID: "s1",
      NO_COLOR: "1",
    },
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { exit, stdout, stderr };
};

const history = () => {
  const dir = join(config, "kaneo", "sessions");
  return readdirSync(dir)
    .sort()
    .map((f) => `${f}\n${readFileSync(join(dir, f), "utf8")}`)
    .join("\n");
};

const attachment = () => existsSync(join(config, "kaneo", "sessions", "s1.json"));

describe("a write whose reply cannot be read", () => {
  test("session attach says the marker is there and nothing is recorded here", async () => {
    spoil = true;
    const r = await kaneo("session", "attach", "2");
    expect(r.exit).toBe(1);
    expect(r.stderr).toContain("posted the marker on #2 on the server");
    expect(r.stderr).toContain("nothing is recorded here for it");
    expect(r.stderr).toContain("`kaneo session attach 'ALP#2'` records it here, and posts a second marker");
    expect(r.stderr).toContain("`kaneo session status` shows what is held here");
    expect(attachment()).toBe(false);
    expect(posts).toEqual(["/api/comment/task-a2"]);
  }, 30_000);

  test("session next says it keeps no local record", async () => {
    spoil = true;
    const r = await kaneo("session", "next", "--task", "2", "later");
    expect(r.exit).toBe(1);
    expect(r.stderr).toContain("posted the marker on #2 on the server");
    expect(r.stderr).toContain("this command keeps no local record");
    expect(r.stderr).toContain(
      "it can be run again, that would only post a second marker; `kaneo comment ls 'ALP#2'` shows it",
    );
    expect(posts).toEqual(["/api/comment/task-a2"]);
  }, 30_000);

  test("session close says the attachment here is unchanged", async () => {
    const attach = await kaneo("session", "attach", "2");
    expect(attach.exit, attach.stderr).toBe(0);
    const before = history();
    spoil = true;
    const r = await kaneo("session", "close");
    expect(r.exit).toBe(1);
    expect(r.stderr).toContain("posted the marker on #2 on the server");
    expect(r.stderr).toContain("the attachment and history here are unchanged");
    expect(r.stderr).toContain(
      "`kaneo session close --task 'ALP#2'` again finishes closing here, and posts a second close marker",
    );
    expect(attachment()).toBe(true);
    expect(history()).toBe(before);
    expect(posts).toEqual(["/api/comment/task-a2", "/api/comment/task-a2"]);
  }, 30_000);

  test("comment add says the comment was written", async () => {
    spoil = true;
    const r = await kaneo("comment", "add", "2", "hello");
    expect(r.exit).toBe(1);
    expect(r.stderr).toContain("commented on #2 on the server, but its reply could not be read");
    expect(r.stderr).toContain("do not run it again, that would repeat the write; `kaneo comment ls 'ALP#2'` shows it");
    expect(posts).toEqual(["/api/comment/task-a2"]);
  }, 30_000);

  test("task create says the task was written", async () => {
    spoil = true;
    const r = await kaneo("task", "create", "New one");
    expect(r.exit).toBe(1);
    expect(r.stderr).toContain('created "New one" on the server, but its reply could not be read');
    expect(r.stderr).toContain(
      "do not run it again, that would repeat the write; `kaneo task ls -p proj-alpha` shows it",
    );
    expect(posts).toEqual(["/api/task/proj-alpha"]);
  }, 30_000);

  test("task create --link in a required project keeps a task whose link reply cannot be read", async () => {
    requireLinks();
    spoilLink = true;
    const r = await kaneo("task", "create", "Tracked", "--link", "https://app.clickup.com/t/86abc");
    expect(r.exit).toBe(1);
    expect(r.stderr).toContain(
      "linked https://app.clickup.com/t/86abc to #4 on the server, but its reply could not be read",
    );
    expect(r.stderr).toContain("`kaneo task external-links 4 -p proj-alpha` shows it");
    expect(deletes).toEqual([]);
    const ls = await kaneo("task", "ls", "--human");
    expect(ls.stdout).toContain("Tracked");
    const links = await kaneo("task", "external-links", "4", "--json");
    expect(JSON.parse(links.stdout).map((l: { url: string }) => l.url)).toEqual(["https://app.clickup.com/t/86abc"]);
  }, 30_000);

  test("a reply that can be read is not touched", async () => {
    const r = await kaneo("comment", "add", "2", "hello");
    expect(r.exit, r.stderr).toBe(0);
    expect(r.stderr).not.toContain("on the server, but");
  }, 30_000);
});
