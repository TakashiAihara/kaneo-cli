import { readFileSync } from "node:fs";

// What the unattended worker's change may touch. The guard job runs this file
// by itself, from a copy outside the repository, so it imports nothing that
// has to be installed:
//
//   bun gate.ts <output of git diff --raw -z>

export type Change = { path: string; mode: string };

// `git diff --raw -z` emits "<meta>\0<path>\0" pairs; the meta's second mode
// field is the new file mode, 000000 for a deletion.
export function parseRaw(raw: string): Change[] {
  const parts = raw === "" ? [] : raw.replace(/\0$/, "").split("\0");
  const changes: Change[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const fields = parts[i]!.split(" ");
    const path = parts[i + 1];
    if (!parts[i]!.startsWith(":") || fields.length !== 5 || path === undefined || path === "") {
      throw new Error("git diff --raw returned an unexpected shape");
    }
    changes.push({ path, mode: fields[1]! });
  }
  return changes;
}

// git's new-file mode for each entry: 100644 and 100755 are regular files,
// 000000 a deletion. A symlink (120000) or a submodule (160000) is refused
// even under src/.
const ALLOWED_MODES = new Set(["100644", "100755", "000000"]);

const under = (path: string, dir: string) => path.startsWith(`${dir}/`);

const inScope = (path: string) =>
  path === "README.md" || under(path, "src") || under(path, "tests") || under(path, "docs");

const hasHiddenSegment = (path: string) => path.split("/").some((segment) => segment.startsWith("."));

export function problems(changes: Change[], openFiles: string[]): string[] {
  const found: string[] = [];
  const open = new Set(openFiles);
  for (const change of changes) {
    // One path gives at most one problem, so the checks are exclusive.
    if (!inScope(change.path)) {
      found.push(`${change.path} is outside the allowed paths: only src/, tests/, docs/ and README.md`);
    } else if (hasHiddenSegment(change.path)) {
      found.push(`${change.path} has a path segment starting with "."`);
    } else if (!ALLOWED_MODES.has(change.mode)) {
      found.push(`${change.path} has mode ${change.mode}; only regular files and deletions may change`);
    } else if (under(change.path, "src") && open.has(change.path)) {
      found.push(`${change.path} is also changed by an open pull request`);
    }
  }
  if (!changes.some((change) => under(change.path, "src"))) {
    found.push("the change touches nothing under src/");
  }
  return found;
}

if (import.meta.main) {
  // The open pull requests were compared in the work job; this is about where
  // the change may reach at all.
  const found = problems(parseRaw(readFileSync(process.argv[2]!, "utf8")), []);
  for (const problem of found) console.log(`::error::${problem}`);
  if (found.length > 0) process.exitCode = 1;
}
