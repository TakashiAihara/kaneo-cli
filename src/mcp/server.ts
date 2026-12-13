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
  listComments,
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

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const id = z.string().min(1);
const priority = z.enum(PRIORITIES as [string, ...string[]]);

type Tool = { description: string; input: z.ZodType; call: (args: never) => Promise<unknown> };

const tool = <S extends z.ZodType>(
  description: string,
  input: S,
  call: (args: z.infer<S>) => Promise<unknown>,
): Tool => ({ description, input, call: call as (args: never) => Promise<unknown> });

const updateFields = ["title", "description", "status", "priority", "dueDate", "assigneeId"] as const;

export const TOOLS: Record<string, Tool> = {
  list_workspaces: tool("List the workspaces the API key can reach.", z.strictObject({}), () => listWorkspaces()),
  list_projects: tool(
    "List the projects of a workspace.",
    z.strictObject({ workspaceId: id, includeArchived: z.boolean().optional() }),
    (a) => listProjectsIn(a.workspaceId, a.includeArchived ?? false),
  ),
  list_tasks: tool(
    "List the tasks of a project, most urgent first. Descriptions may be left out; get_task reads one in full.",
    z.strictObject({ projectId: id, status: z.string().min(1).optional(), priority: priority.optional() }),
    async (a) => projectTasks(await getBoard(a.projectId, { status: a.status, priority: a.priority })),
  ),
  get_task: tool(
    "Read one task in full, by its id or by its project and number.",
    z.union([z.strictObject({ taskId: id }), z.strictObject({ projectId: id, number: z.int().positive() })]),
    async (a) => {
      if ("taskId" in a) return getTask(a.taskId);
      const { board, task } = await findTaskByNumber(a.projectId, a.number);
      if (task === undefined) throw new Error(`no task ${board.projectSlug}-${a.number} in project ${a.projectId}`);
      return getTask(task.id);
    },
  ),
  create_task: tool(
    "Create a task in a project. Priority defaults to medium and status to to-do.",
    z.strictObject({
      projectId: id,
      title: z.string().trim().min(1),
      description: z.string().optional(),
      priority: priority.optional(),
      status: z.string().min(1).optional(),
      dueDate: z.iso.datetime({ offset: true }).optional(),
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
    "Change fields of a task. Only the fields given are written; an empty dueDate or assigneeId clears it.",
    z
      .strictObject({
        taskId: id,
        title: z.string().trim().min(1).optional(),
        description: z.string().optional(),
        status: z.string().min(1).optional(),
        priority: priority.optional(),
        dueDate: z.union([z.iso.datetime({ offset: true }), z.literal("")]).optional(),
        assigneeId: z.union([id, z.literal("")]).optional(),
      })
      .refine((a) => updateFields.some((f) => a[f] !== undefined), { message: "give at least one field to change" }),
    async (a) => {
      // One route per field, as `task update` writes them: PUT /task/{id}
      // needs every field and answers 400 to a partial body.
      if (a.title !== undefined) await setTaskTitle(a.taskId, a.title);
      if (a.description !== undefined) await setTaskDescription(a.taskId, a.description);
      if (a.status !== undefined) await setTaskStatus(a.taskId, a.status);
      if (a.priority !== undefined) await setTaskPriority(a.taskId, a.priority);
      if (a.dueDate !== undefined) await setTaskDueDate(a.taskId, a.dueDate);
      if (a.assigneeId !== undefined) await setTaskAssignee(a.taskId, a.assigneeId);
      return getTask(a.taskId);
    },
  ),
  list_comments: tool("List the comments on a task.", z.strictObject({ taskId: id }), (a) => listComments(a.taskId)),
  add_comment: tool(
    "Add a comment to a task.",
    z.strictObject({ taskId: id, content: z.string().trim().min(1) }),
    (a) => addComment(a.taskId, a.content),
  ),
  search: tool(
    "Search tasks, comments and activities in a workspace, optionally within one project.",
    z.strictObject({ workspaceId: id, query: z.string().trim().min(1), projectId: id.optional() }),
    async (a) =>
      (await search({ query: a.query, workspaceId: a.workspaceId, projectId: a.projectId ?? "", type: "", limit: "" }))
        .found,
  ),
  list_labels: tool("List the labels of a workspace.", z.strictObject({ workspaceId: id }), (a) =>
    listWorkspaceLabels(a.workspaceId),
  ),
  attach_label: tool("Put a workspace label on a task.", z.strictObject({ labelId: id, taskId: id }), (a) =>
    attachLabel(a.labelId, a.taskId),
  ),
  link_tasks: tool(
    "Relate two tasks. For a subtask, the source is the parent.",
    z.strictObject({
      sourceTaskId: id,
      targetTaskId: id,
      relationType: z.enum(RELATION_TYPES as [string, ...string[]]),
    }),
    (a) => linkTasks(a.sourceTaskId, a.targetTaskId, a.relationType),
  ),
};

const toolList = Object.entries(TOOLS).map(([name, t]) => {
  const { $schema: _, ...schema } = z.toJSONSchema(t.input, { io: "input", unrepresentable: "any" }) as Record<
    string,
    unknown
  >;
  // A union of objects has no top-level type, which the tools/list schema
  // requires to be "object".
  return { name, description: t.description, inputSchema: { type: "object", ...schema } };
});

type Message = { jsonrpc: "2.0"; id?: string | number | null; method?: string; params?: unknown };

const reply = (msgId: Message["id"], result: unknown) => Response.json({ jsonrpc: "2.0", id: msgId, result });
const fail = (msgId: Message["id"] | null, code: number, message: string, status = 200) =>
  Response.json({ jsonrpc: "2.0", id: msgId ?? null, error: { code, message } }, { status });

const text = (value: string, isError = false) => ({ content: [{ type: "text", text: value }], isError });

const callTool = async (params: unknown) => {
  const p = (params ?? {}) as { name?: unknown; arguments?: unknown };
  const name = typeof p.name === "string" ? p.name : "";
  if (!Object.hasOwn(TOOLS, name)) return null;
  const t = TOOLS[name]!;
  const parsed = t.input.safeParse(p.arguments ?? {});
  if (!parsed.success) return text(`invalid arguments: ${z.prettifyError(parsed.error)}`, true);
  try {
    return text(JSON.stringify(await t.call(parsed.data as never), null, 2));
  } catch (e) {
    return text(e instanceof Error ? e.message : String(e), true);
  }
};

// Compared as digests so the time taken says nothing about the length either.
const digest = (s: string) => createHash("sha256").update(s).digest();
const authorized = (header: string | null, token: string) =>
  header !== null && timingSafeEqual(digest(header), digest(`Bearer ${token}`));

export const MCP_PATH = "/mcp";

// The Origin check the transport asks for guards against DNS rebinding, which
// needs a browser to send the token on its own; it cannot here, since the token
// travels in a header the caller sets, so the bearer check covers it.
export const handle = async (req: Request, token: string): Promise<Response> => {
  if (new URL(req.url).pathname !== MCP_PATH) return new Response("not found", { status: 404 });
  if (!authorized(req.headers.get("authorization"), token)) {
    return new Response("unauthorized", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
  }
  if (req.method !== "POST") return new Response("method not allowed", { status: 405, headers: { Allow: "POST" } });

  let msg: Message;
  try {
    msg = (await req.json()) as Message;
  } catch {
    return fail(null, -32700, "parse error", 400);
  }
  // shortcut: batches are refused; protocol 2025-03-26 allowed them, later versions dropped them.
  if (msg === null || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    return fail(null, -32600, "invalid request", 400);
  }
  // A notification or a response from the client is acknowledged and nothing more.
  if (msg.id === undefined || typeof msg.method !== "string") return new Response(null, { status: 202 });

  switch (msg.method) {
    case "initialize": {
      const asked = (msg.params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
      const protocolVersion =
        typeof asked === "string" && PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0];
      return reply(msg.id, { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "kaneo", version } });
    }
    case "ping":
      return reply(msg.id, {});
    case "tools/list":
      return reply(msg.id, { tools: toolList });
    case "tools/call": {
      const result = await callTool(msg.params);
      return result === null ? fail(msg.id, -32602, "unknown tool") : reply(msg.id, result);
    }
    default:
      return fail(msg.id, -32601, `method not found: ${msg.method}`);
  }
};
