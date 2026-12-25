import { writeFileSync } from "node:fs";
import { z } from "zod";
import type { Candidate } from "./work";

// Picks the issues tonight's unattended run may work on. An issue's text
// becomes a prompt for an editing agent, so only issues the owner wrote — or
// the bot relayed with the devin-review label — are eligible: on a public
// repository anyone can open an issue.
//
//   bun scripts/devin-issue/pick.ts <out-file>
//
// Reads GITHUB_REPOSITORY (owner/name) for the owner check and asks gh for
// the open issues and pull requests. The out file holds the first three
// candidates with their kept comments, plus every path an open pull request
// changes so the gate can refuse a collision.

export type ListedIssue = {
  number: number;
  title: string;
  body: string;
  author: { login: string };
  labels: { name: string }[];
};

const EFFORT_SMALL = "effort/small";
const DEVIN_REVIEW = "devin-review";
const ACTIONS_BOT = "app/github-actions";

const DROPPED_LABELS = [
  "status/needs-discussion",
  "status/blocked",
  "status/in-progress",
  "needs/information",
  "type/test",
  "type/documentation",
  "type/chore",
];

// Highest priority first; an issue with no priority label sorts last.
const PRIORITY = ["priority/critical", "priority/high", "priority/medium", "priority/low"];

// devin-review labels no priority; its own workflow writes the severity as a
// line of the body.
const SEVERITY = /^- 重要度: (high|medium|low)$/m;

const priorityRank = (issue: ListedIssue): number => {
  const names = issue.labels.map((label) => label.name);
  const severity = names.includes(DEVIN_REVIEW) ? SEVERITY.exec(issue.body)?.[1] : undefined;
  if (severity !== undefined && !names.some((name) => name.startsWith("priority/"))) names.push(`priority/${severity}`);
  let rank = PRIORITY.length;
  for (const [index, label] of PRIORITY.entries()) {
    if (names.includes(label) && index < rank) rank = index;
  }
  return rank;
};

export function candidates(
  issues: ListedIssue[],
  openPullRequests: { title: string; body: string }[],
  owner: string,
): ListedIssue[] {
  // "owner/name#12" is an issue of another repository.
  const mentioned = new Set<number>();
  for (const pr of openPullRequests) {
    for (const match of `${pr.title}\n${pr.body}`.matchAll(/(?<![\w/.-])#(\d+)/g)) {
      mentioned.add(Number(match[1]));
    }
  }
  return issues
    .filter((issue) => {
      const names = new Set(issue.labels.map((label) => label.name));
      if (!names.has(EFFORT_SMALL) && !names.has(DEVIN_REVIEW)) return false;
      if (issue.author.login !== owner && !(issue.author.login === ACTIONS_BOT && names.has(DEVIN_REVIEW))) {
        return false;
      }
      if (DROPPED_LABELS.some((label) => names.has(label))) return false;
      return !mentioned.has(issue.number);
    })
    .sort((a, b) => priorityRank(a) - priorityRank(b) || b.number - a.number);
}

export type ListedComment = { body: string; author_association: string; user: { login: string; type: string } | null };

// Comments become part of the prompt too, so only the owner's are read, and the
// ones this workflow left: the owner's answer needs the question it answers.
export function trustedComments(comments: ListedComment[]): string[] {
  return comments
    .filter(
      (comment) =>
        comment.author_association === "OWNER" ||
        (comment.user?.type === "Bot" &&
          comment.user.login === "github-actions[bot]" &&
          comment.body.includes("<!-- devin-issue -->")),
    )
    .map((comment) => comment.body);
}

const IssueJson = z.object({
  number: z.number().int(),
  title: z.string(),
  // gh passes a null body through for an issue opened without one.
  body: z.string().nullable(),
  // A deleted account reads as null; it can never be the owner, so it maps
  // to a login nothing matches.
  author: z.object({ login: z.string() }).nullable(),
  labels: z.array(z.object({ name: z.string() })),
});

const PrJson = z.object({
  number: z.number().int(),
  title: z.string(),
  body: z.string().nullable(),
  isCrossRepository: z.boolean(),
});

// --slurp wraps the pages in one more array.
const FilePages = z.array(z.array(z.object({ filename: z.string() })));
const CommentPages = z.array(
  z.array(
    z.object({
      author_association: z.string(),
      user: z.object({ login: z.string(), type: z.string() }).nullable(),
      body: z.string(),
    }),
  ),
);

// A failed call or an output of another shape is an error, never an empty
// list: picking from a partial read would silently skip real candidates.
const ghJson = (args: string[], what: string): unknown => {
  const run = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`${what} failed: ${run.stderr.toString().trim()}`);
  try {
    return JSON.parse(run.stdout.toString());
  } catch {
    throw new Error(`${what} did not return JSON`);
  }
};

const ghParsed = <T>(schema: z.ZodType<T>, args: string[], what: string): T => {
  const parsed = schema.safeParse(ghJson(args, what));
  if (!parsed.success) throw new Error(`${what} returned an unexpected shape`);
  return parsed.data;
};

const main = () => {
  const outFile = process.argv[2];
  if (outFile === undefined) throw new Error("usage: bun scripts/devin-issue/pick.ts <out-file>");
  const repo = process.env.GITHUB_REPOSITORY ?? "";
  const parts = repo.split("/");
  if (parts.length !== 2 || parts[0] === "" || parts[1] === "") {
    throw new Error("GITHUB_REPOSITORY must be owner/name");
  }
  const owner = parts[0]!;

  const issues = ghParsed(
    z.array(IssueJson),
    ["issue", "list", "--state", "open", "--limit", "1000", "--json", "number,title,body,author,labels"],
    "gh issue list",
  ).map((issue): ListedIssue => ({
    number: issue.number,
    title: issue.title,
    body: issue.body ?? "",
    author: issue.author ?? { login: "" },
    labels: issue.labels,
  }));
  // A pull request from a fork is anyone's: its text could take every issue
  // out of the running, and its file names would end up in the prompt.
  const prs = ghParsed(
    z.array(PrJson),
    ["pr", "list", "--state", "open", "--limit", "200", "--json", "number,title,body,isCrossRepository"],
    "gh pr list",
  ).filter((pr) => !pr.isCrossRepository);
  // Not gh pr list's own files field, which holds the first 100 of a pull
  // request and does not say so.
  const openFiles = [
    ...new Set(
      prs.flatMap((pr) =>
        ghParsed(
          FilePages,
          ["api", "--paginate", "--slurp", `repos/${repo}/pulls/${pr.number}/files?per_page=100`],
          `the files of pull request ${pr.number}`,
        )
          .flat()
          .map((file) => file.filename),
      ),
    ),
  ].sort();

  const picked = candidates(
    issues,
    prs.map((pr) => ({ title: pr.title, body: pr.body ?? "" })),
    owner,
  ).slice(0, 3);

  const out: Candidate[] = [];
  for (const issue of picked) {
    const comments = trustedComments(
      ghParsed(
        CommentPages,
        ["api", "--paginate", "--slurp", `repos/${repo}/issues/${issue.number}/comments?per_page=100`],
        `the comments of issue ${issue.number}`,
      ).flat(),
    );
    out.push({ number: issue.number, title: issue.title, body: issue.body, comments });
  }

  writeFileSync(outFile, `${JSON.stringify({ candidates: out, openFiles }, null, 2)}\n`);
  if (out.length === 0) {
    console.log("no candidate");
  } else {
    for (const issue of out) console.log(`#${issue.number} ${issue.title}`);
  }
};

if (import.meta.main) {
  try {
    main();
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
