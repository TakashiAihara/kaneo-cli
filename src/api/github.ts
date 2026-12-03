// The few GitHub reads `link check` needs. Kaneo's own GitHub integration is
// not used: it needs a GitHub App on the instance, and a manual link to an issue
// is what a task carries without one.

export type GitHubIssue = { number: number; title: string; body: string; url: string; state: string };

const REQUEST_TIMEOUT_MS = 30_000;

// GITHUB_API_URL is what GitHub's own runners set, and what points the reads at
// an Enterprise host or a test server.
const apiBase = (): string => (process.env.GITHUB_API_URL ?? "").replace(/\/+$/, "") || "https://api.github.com";

// The token gh would use: GH_TOKEN, then GITHUB_TOKEN, then gh's own login, so
// a machine where gh works needs nothing more. A private repository answers 404
// without one, which would read as a repository with no issues.
const githubToken = (): string => {
  for (const name of ["GH_TOKEN", "GITHUB_TOKEN"]) {
    const value = (process.env[name] ?? "").trim();
    if (value !== "") return value;
  }
  let out = "";
  try {
    const gh = Bun.spawnSync(["gh", "auth", "token"], { stdout: "pipe", stderr: "pipe" });
    if (gh.exitCode === 0) out = gh.stdout.toString().trim();
  } catch {
    // gh is not installed; the error below says what to set instead.
  }
  if (out === "") throw new Error("no GitHub token: set GH_TOKEN or GITHUB_TOKEN, or log in with `gh auth login`");
  return out;
};

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

// Every issue of a repository, pull requests left out (the issues route lists
// both). since bounds the read by last update, as GitHub's own parameter does.
export const listIssues = async (repo: string, since: string): Promise<GitHubIssue[]> => {
  if (!REPO.test(repo)) throw new Error(`--repo ${JSON.stringify(repo)} is not <owner>/<repo>`);
  const token = githubToken();
  const query = new URLSearchParams({ state: "all", per_page: "100" });
  if (since !== "") query.set("since", since);
  let next: string | undefined = `${apiBase()}/repos/${repo}/issues?${query}`;
  const issues: GitHubIssue[] = [];
  while (next !== undefined) {
    const res: Response = await fetch(next, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`GET ${new URL(next).pathname}: ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const page = (await res.json()) as {
      number: number;
      title: string;
      body: string | null;
      html_url: string;
      state: string;
      pull_request?: unknown;
    }[];
    for (const i of page) {
      if (i.pull_request !== undefined) continue;
      issues.push({ number: i.number, title: i.title, body: i.body ?? "", url: i.html_url, state: i.state });
    }
    next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("link") ?? "")?.[1];
  }
  return issues;
};
