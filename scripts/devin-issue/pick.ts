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

const priorityRank = (issue: ListedIssue): number => {
  const names = issue.labels.map((label) => label.name);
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
  // "#<number>" counts only when no digit follows it, so "#22" does not
  // mention issue 2 and "#300" does not mention issue 30.
  const mentioned = new Set<number>();
  for (const pr of openPullRequests) {
    for (const match of `${pr.title}\n${pr.body}`.matchAll(/#(\d+)(?!\d)/g)) {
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
  title: z.string(),
  body: z.string().nullable(),
  files: z.array(z.object({ path: z.string() })),
});

const CommentsJson = z.object({
  comments: z.array(
    z.object({
      authorAssociation: z.string(),
      author: z.object({ login: z.string() }).nullable(),
      body: z.string(),
    }),
  ),
});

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
  const prs = ghParsed(
    z.array(PrJson),
    ["pr", "list", "--state", "open", "--limit", "200", "--json", "number,title,body,files"],
    "gh pr list",
  );
  const openFiles = [...new Set(prs.flatMap((pr) => pr.files.map((file) => file.path)))].sort();

  const picked = candidates(
    issues,
    prs.map((pr) => ({ title: pr.title, body: pr.body ?? "" })),
    owner,
  ).slice(0, 3);

  const out: Candidate[] = [];
  for (const issue of picked) {
    const view = ghParsed(
      CommentsJson,
      ["issue", "view", String(issue.number), "--json", "comments"],
      `gh issue view ${issue.number}`,
    );
    const comments = view.comments
      .filter(
        (comment) =>
          comment.authorAssociation === "OWNER" ||
          (comment.author?.login === "github-actions" && comment.body.includes("<!-- devin-issue -->")),
      )
      .map((comment) => comment.body);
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
