import { apiKey, type App } from "./app";
import { noArgs, type RunContext } from "./args";
import { allProjects, slugOr } from "./lookup";
import {
  createExternalLink,
  getBoard,
  listComments,
  listExternalLinks,
  projectTasks,
  type ExternalLink,
} from "../api/kaneo";
import { listIssues, type GitHubIssue } from "../api/github";
import { sessionIds } from "../session/marker";

// A task a session was attached to, as the check names it.
export type SessionTask = { taskId: string; ref: string; title: string };

type LinkRow = {
  issue: number;
  url: string;
  title: string;
  // linked: the task already links the issue. unlinked: it does not (fixed once
  // --fix added the link). no-session: no known session's mark is in the issue.
  // ambiguous: marks of sessions on more than one task are, so none is picked.
  result: "linked" | "unlinked" | "fixed" | "no-session" | "ambiguous";
  task: SessionTask | null;
  candidates: SessionTask[];
};

// Which tasks an issue's body points at through the marks of the sessions that
// were attached to them. A mark is matched as a substring: the command that
// makes it decides its shape, and a short or common one will match by chance.
export const tasksMarkedIn = (body: string, byStamp: Map<string, SessionTask[]>): SessionTask[] => {
  const found = new Map<string, SessionTask>();
  for (const [stamp, tasks] of byStamp) {
    if (!body.includes(stamp)) continue;
    for (const t of tasks) found.set(t.taskId, t);
  }
  return [...found.values()];
};

// Runs the configured command for one session id. A command that fails or
// prints nothing yields no mark rather than stopping the check: the session's
// issues are then reported as no-session, which is what the reader can act on.
const STAMP_TIMEOUT_MS = 10_000;

const stampOf = (command: string, sessionId: string): string => {
  const run = Bun.spawnSync(["sh", "-c", command], {
    env: { ...process.env, KANEO_SESSION_ID: sessionId },
    stdout: "pipe",
    stderr: "pipe",
    timeout: STAMP_TIMEOUT_MS,
  });
  return run.exitCode === 0 ? run.stdout.toString().trim() : "";
};

// Runs fn over items with at most limit in flight, keeping the input order.
const mapLimit = async <T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> => {
  const out: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
};

const READS_IN_FLIGHT = 8;

const rowLine = (row: LinkRow): string => {
  const where = row.task !== null ? `${row.task.ref} ${row.task.title}` : row.candidates.map((t) => t.ref).join(", ");
  return `#${String(row.issue).padEnd(5)} ${row.result.padEnd(10)} ${row.title}${where === "" ? "" : `  -> ${where}`}`;
};

export const linkCommand = {
  name: "link",
  short: "Check that issues are linked to the task whose session wrote them",
  children: [
    {
      name: "check",
      use: "check --repo <owner/repo>",
      short: "List a repository's issues that are not linked to the task whose session wrote them",
      long:
        "List a repository's issues that are not linked to the task whose session\n" +
        "wrote them.\n\n" +
        "A session is tied to an issue by a mark it leaves in the issue body. The\n" +
        "mark is what session_stamp_command in the config prints for the session\n" +
        "id in KANEO_SESSION_ID; it is run for every session a task's comments\n" +
        "name, across every workspace the key reaches. An issue carrying the mark\n" +
        "of sessions on exactly one task is checked against that task's links;\n" +
        "--fix adds the missing link. Exits 1 while an issue is left unlinked.",
      args: noArgs("kaneo link check"),
      flags: [
        { name: "repo", type: "string" as const, usage: "GitHub repository, as owner/repo", defaultValue: "" },
        {
          name: "since",
          type: "string" as const,
          usage: "only issues updated at or after this time (ISO 8601)",
          defaultValue: "",
        },
        { name: "fix", type: "bool" as const, usage: "link each unlinked issue to its task", defaultValue: "false" },
      ],
      run: async ({ flags, app }: RunContext<App>) => {
        const repo = String(flags.repo ?? "").trim();
        if (repo === "") throw new Error("--repo is required");
        const since = String(flags.since ?? "").trim();
        if (since !== "" && Number.isNaN(Date.parse(since)))
          throw new Error(`--since ${JSON.stringify(since)} is not a time`);
        const command = (app.global.sessionStampCommand ?? "").trim();
        if (command === "") throw new Error(`set session_stamp_command in ${app.global.path}`);
        apiKey(app);
        const fix = flags.fix === true;

        const issues: GitHubIssue[] = await listIssues(repo, since);

        // Every task of every project, archived ones included: a session may
        // have written an issue from a task that has since been put away.
        const { found, unlisted } = await allProjects(true);
        if (unlisted.length > 0)
          throw new Error("could not list the projects of every workspace; the check would be partial");
        const tasks = (
          await mapLimit(found, READS_IN_FLIGHT, async ({ project }) =>
            projectTasks(await getBoard(project.id)).map((t) => ({
              taskId: t.id,
              ref: `${slugOr(project.slug, project.id)}#${t.number}`,
              title: t.title,
            })),
          )
        ).flat();

        const bySession = new Map<string, SessionTask[]>();
        await mapLimit(tasks, READS_IN_FLIGHT, async (task) => {
          for (const id of sessionIds(await listComments(task.taskId))) {
            bySession.set(id, [...(bySession.get(id) ?? []), task]);
          }
        });
        const byStamp = new Map<string, SessionTask[]>();
        for (const [id, held] of bySession) {
          const stamp = stampOf(command, id);
          if (stamp === "") continue;
          byStamp.set(stamp, [...(byStamp.get(stamp) ?? []), ...held]);
        }

        const links = new Map<string, Promise<ExternalLink[]>>();
        const linksOf = (taskId: string) => {
          if (!links.has(taskId)) links.set(taskId, listExternalLinks(taskId));
          return links.get(taskId)!;
        };
        const rows: LinkRow[] = [];
        for (const issue of issues) {
          const candidates = tasksMarkedIn(issue.body, byStamp);
          const base = { issue: issue.number, url: issue.url, title: issue.title, candidates };
          if (candidates.length !== 1) {
            rows.push({ ...base, result: candidates.length === 0 ? "no-session" : "ambiguous", task: null });
            continue;
          }
          const task = candidates[0]!;
          if ((await linksOf(task.taskId)).some((l) => l.url === issue.url)) {
            rows.push({ ...base, result: "linked", task });
            continue;
          }
          if (fix) {
            await createExternalLink(task.taskId, { url: issue.url, title: issue.title.slice(0, 200) });
            rows.push({ ...base, result: "fixed", task });
            continue;
          }
          rows.push({ ...base, result: "unlinked", task });
        }

        for (const row of rows) app.out.human(rowLine(row));
        app.out.data(rows);
        const left = rows.filter((r) => r.result === "unlinked").length;
        if (left > 0)
          throw new Error(
            `${left} ${left === 1 ? "issue is" : "issues are"} not linked to the task of the session that wrote it; --fix adds the links`,
          );
      },
    },
  ],
};
