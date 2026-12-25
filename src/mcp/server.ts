import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  addComment,
  attachLabel,
  createTask,
  findTaskByNumber,
  getBoard,
  getTask,
  linkTasks,
  listColumns,
  listComments,
  listMembers,
  listProjectsIn,
  listWorkspaceLabels,
  listWorkspaces,
  PRIORITIES,
  projectTasks,
  RELATION_TYPES,
  search,
  setTaskAssignee,
  setTaskDescription,
  setTaskDueDate,
  setTaskPriority,
  setTaskStatus,
  setTaskTitle,
} from "../api/kaneo";
import { version } from "../version";

// A remote MCP server over the Streamable HTTP transport, stateless and
// JSON-only: every POST carries one JSON-RPC message and is answered in the
// response body, so there is no session to keep and no SSE stream to hold
// open. The tools are a fixed allowlist over the same API calls the commands
// make, rather than a pass-through to the command line, because commands read
// local files, stdin and hooks, and a caller of this server is remote.
// The design is in docs/design/mcp-server.md.

// 2025-03-26 is left out: it allowed JSON-RPC batches, which this server refuses.
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18"];

const id = z.string().trim().min(1);
const priority = z.enum(PRIORITIES as [string, ...string[]]);
const instant = z.iso.datetime({ offset: true });

type Tool = {
  description: string;
  readOnly: boolean;
  input: z.ZodType;
  call: (args: never) => Promise<unknown>;
};

const tool = <S extends z.ZodType>(
  description: string,
  readOnly: boolean,
  input: S,
  call: (args: z.infer<S>) => Promise<unknown>,
): Tool => ({ description, readOnly, input, call: call as (args: never) => Promise<unknown> });

const READ = true;
const WRITE = false;

const TOOLS: Record<string, Tool> = {
  list_workspaces: tool("List the workspaces the API key can reach.", READ, z.strictObject({}), () => listWorkspaces()),
  list_members: tool(
    "List the members of a workspace: the user ids an assigneeId takes.",
    READ,
    z.strictObject({ workspaceId: id }),
    (a) => listMembers(a.workspaceId),
  ),
  list_projects: tool(
    "List the projects of a workspace.",
    READ,
    z.strictObject({ workspaceId: id, includeArchived: z.boolean().optional() }),
    (a) => listProjectsIn(a.workspaceId, a.includeArchived ?? false),
  ),
  list_columns: tool(
    "List the columns of a project. A column's slug is the status value of the tasks in it.",
    READ,
    z.strictObject({ projectId: id }),
    (a) => listColumns(a.projectId),
  ),
  list_tasks: tool(
    "List the tasks of a project, most urgent first. Descriptions may be left out; get_task reads one in full.",
    READ,
    z.strictObject({ projectId: id, status: id.optional(), priority: priority.optional() }),
    async (a) => projectTasks(await getBoard(a.projectId, { status: a.status, priority: a.priority })),
  ),
  // One flat object rather than a union of two: a union becomes a top-level
  // anyOf, which tool input schemas for Claude do not take.
  get_task: tool(
    "Read one task in full: give taskId, or projectId and number.",
    READ,
    z
      .strictObject({ taskId: id.optional(), projectId: id.optional(), number: z.int().positive().optional() })
      .refine((a) => (a.taskId !== undefined) !== (a.projectId !== undefined && a.number !== undefined), {
        message: "give taskId, or projectId and number, not both",
      }),
    async (a) => {
      if (a.taskId !== undefined) return getTask(a.taskId);
      const { board, task } = await findTaskByNumber(a.projectId!, a.number!);
      if (task === undefined) throw new Error(`no task ${board.projectSlug}-${a.number} in project ${a.projectId}`);
      return getTask(task.id);
    },
  ),
  create_task: tool(
    "Create a task in a project. Priority defaults to medium and status to to-do.",
    WRITE,
    z.strictObject({
      projectId: id,
      title: z.string().trim().min(1),
      description: z.string().optional(),
      priority: priority.optional(),
      status: id.optional(),
      dueDate: instant.optional(),
      assigneeId: id.optional(),
    }),
    (a) =>
      createTask(a.projectId, {
        title: a.title,
        description: a.description ?? "",
        priority: a.priority ?? "",
        status: a.status ?? "",
        startDate: "",
        dueDate: a.dueDate ?? "",
        assigneeId: a.assigneeId ?? "",
      }),
  ),
  update_task: tool(
    "Change fields of a task. Only the fields given are written, status first; an empty dueDate or assigneeId clears it.",
    WRITE,
    z
      .strictObject({
        taskId: id,
        status: id.optional(),
        title: z.string().trim().min(1).optional(),
        description: z.string().optional(),
        priority: priority.optional(),
        dueDate: z.union([instant, z.literal("")]).optional(),
        assigneeId: z.string().trim().optional(),
      })
      .refine((a) => UPDATES.some(([field]) => a[field] !== undefined), {
        message: "give at least one field to change",
      }),
    async (a) => {
      // One route per field, as `task update` writes them: PUT /task/{id}
      // needs every field and answers 400 to a partial body. Status goes first
      // because a status the project has no column for is the likeliest refusal,
      // and a refusal then leaves nothing written.
      const written: string[] = [];
      for (const [field, write] of UPDATES) {
        const value = a[field];
        if (value === undefined) continue;
        try {
          await write(a.taskId, value);
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          throw new Error(
            `${field}: ${message} (${written.length === 0 ? "nothing was written" : `already written: ${written.join(", ")}`})`,
          );
        }
        written.push(field);
      }
      return getTask(a.taskId);
    },
  ),
  list_comments: tool("List the comments on a task.", READ, z.strictObject({ taskId: id }), (a) =>
    listComments(a.taskId),
  ),
  add_comment: tool(
    "Add a comment to a task.",
    WRITE,
    z.strictObject({ taskId: id, content: z.string().trim().min(1) }),
    (a) => addComment(a.taskId, a.content),
  ),
  search: tool(
    "Search tasks, comments and activities in a workspace, optionally within one project. The query is matched as one substring, spaces included, not word by word; to combine words, search them one at a time.",
    READ,
    z.strictObject({ workspaceId: id, query: z.string().trim().min(1), projectId: id.optional() }),
    async (a) =>
      (await search({ query: a.query, workspaceId: a.workspaceId, projectId: a.projectId ?? "", type: "", limit: "" }))
        .found,
  ),
  list_labels: tool("List the labels of a workspace.", READ, z.strictObject({ workspaceId: id }), (a) =>
    listWorkspaceLabels(a.workspaceId),
  ),
  attach_label: tool("Put a workspace label on a task.", WRITE, z.strictObject({ labelId: id, taskId: id }), (a) =>
    attachLabel(a.labelId, a.taskId),
  ),
  link_tasks: tool(
    "Relate two tasks. For a subtask, the source is the parent.",
    WRITE,
    z.strictObject({
      sourceTaskId: id,
      targetTaskId: id,
      relationType: z.enum(RELATION_TYPES as [string, ...string[]]),
    }),
    (a) => linkTasks(a.sourceTaskId, a.targetTaskId, a.relationType),
  ),
};

type Update = { [K in "status" | "title" | "description" | "priority" | "dueDate" | "assigneeId"]?: string };

const UPDATES: [keyof Update, (taskId: string, value: string) => Promise<unknown>][] = [
  ["status", setTaskStatus],
  ["title", setTaskTitle],
  ["description", setTaskDescription],
  ["priority", setTaskPriority],
  ["dueDate", setTaskDueDate],
  ["assigneeId", setTaskAssignee],
];

const toolList = Object.entries(TOOLS).map(([name, t]) => {
  const { $schema: _, ...inputSchema } = z.toJSONSchema(t.input, { io: "input", unrepresentable: "any" }) as Record<
    string,
    unknown
  >;
  return { name, description: t.description, inputSchema, annotations: { readOnlyHint: t.readOnly } };
});

type Message = {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};
type RequestId = string | number;

const reply = (msgId: RequestId, result: unknown) => Response.json({ jsonrpc: "2.0", id: msgId, result });
const fail = (msgId: RequestId | null, code: number, message: string, status = 200) =>
  Response.json({ jsonrpc: "2.0", id: msgId, error: { code, message } }, { status });

const text = (value: string, isError = false) => ({ content: [{ type: "text", text: value }], isError });

const callTool = async (name: string, args: unknown) => {
  const t = TOOLS[name]!;
  const parsed = t.input.safeParse(args ?? {});
  if (!parsed.success) return text(`invalid arguments: ${z.prettifyError(parsed.error)}`, true);
  try {
    return text(JSON.stringify(await t.call(parsed.data as never), null, 2));
  } catch (e) {
    return text(e instanceof Error ? e.message : String(e), true);
  }
};

// Compared as digests so the time taken says nothing about the length either.
const digest = (s: string) => createHash("sha256").update(s).digest();
// The scheme is case-insensitive (RFC 9110 section 11.1).
const authorized = (header: string | null, token: string) => {
  const presented = /^bearer +(\S+)$/i.exec(header ?? "")?.[1] ?? "";
  return timingSafeEqual(digest(presented), digest(token));
};

export const MCP_PATH = "/mcp";

// One line per tool call and per refused token on stderr, so a client that
// stopped calling, calls that keep failing, or a caller guessing the token can
// be seen in the server's log.
const log = (line: string) => process.stderr.write(`kaneo mcp: ${line}\n`);

const isRequestId = (value: unknown): value is RequestId =>
  typeof value === "string" || (typeof value === "number" && Number.isFinite(value));

// server is Bun's, passed by the serve command; tests that call handle directly
// leave it out.
export const handle = async (
  req: Request,
  token: string,
  server?: { timeout(req: Request, seconds: number): void },
): Promise<Response> => {
  if (new URL(req.url).pathname !== MCP_PATH) return new Response("not found", { status: 404 });
  // A connector calls from a server and sends no Origin. A request that carries
  // one came through a browser, which the transport says to refuse unless the
  // origin is allowed; none is.
  if (req.headers.has("origin")) return new Response("forbidden", { status: 403 });
  if (!authorized(req.headers.get("authorization"), token)) {
    log("refused a request without the token");
    return new Response("unauthorized", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
  }
  // Bun cuts a request idle for 10 s (its default idleTimeout); on Bun 1.4.0 that
  // hit requests without a body at 12 s, and a tool call can wait out a 60 s rate
  // limit. Lifted only past the token check, so a stranger cannot hold a
  // connection open; each request to Kaneo is still bounded by --timeout.
  server?.timeout(req, 0);
  if (req.method !== "POST") return new Response("method not allowed", { status: 405, headers: { Allow: "POST" } });
  const header = req.headers.get("mcp-protocol-version");
  if (header !== null && !PROTOCOL_VERSIONS.includes(header)) {
    return fail(null, -32600, `unsupported MCP-Protocol-Version ${header}`, 400);
  }

  let msg: Message;
  try {
    msg = (await req.json()) as Message;
  } catch {
    return fail(null, -32700, "parse error", 400);
  }
  if (msg === null || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    return fail(null, -32600, "invalid request (batches are not supported)", 400);
  }
  const isNotification = msg.id === undefined && typeof msg.method === "string";
  const isResponse = isRequestId(msg.id) && msg.method === undefined && ("result" in msg || "error" in msg);
  if (isNotification || isResponse) return new Response(null, { status: 202 });
  if (!isRequestId(msg.id) || typeof msg.method !== "string") return fail(null, -32600, "invalid request", 400);
  const msgId = msg.id;

  switch (msg.method) {
    case "initialize": {
      const asked = (msg.params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
      const protocolVersion =
        typeof asked === "string" && PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0];
      return reply(msgId, { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "kaneo", version } });
    }
    case "ping":
      return reply(msgId, {});
    case "tools/list":
      return reply(msgId, { tools: toolList });
    case "tools/call": {
      const p = (msg.params ?? {}) as { name?: unknown; arguments?: unknown };
      const name = typeof p.name === "string" ? p.name : "";
      if (!Object.hasOwn(TOOLS, name)) return fail(msgId, -32602, "unknown tool");
      const started = Date.now();
      const result = await callTool(name, p.arguments);
      log(`${name} ${result.isError ? "error" : "ok"} ${Date.now() - started}ms`);
      return reply(msgId, result);
    }
    default:
      return fail(msgId, -32601, `method not found: ${msg.method}`);
  }
};
