import { readFileSync } from "node:fs";

// What the unattended worker's change may touch. The guard job runs this file
// by itself, from a copy outside the repository, so it imports nothing that
// has to be installed:
//
//   bun gate.ts <output of git diff --raw --numstat -z>

// mode is the new file mode, 000000 for a deletion. removed counts the lines
// of the old file that are gone, and is undefined for a binary file.
export type Change = { path: string; mode: string; removed: number | undefined };

// "<meta>\0<path>\0" for every file, then "<added>\t<removed>\t<path>\0" for
// every file again.
export function parseDiff(output: string): Change[] {
  const shape = () => new Error("git diff --raw --numstat -z returned an unexpected shape");
  const parts = output === "" ? [] : output.replace(/\0$/, "").split("\0");
  const modes = new Map<string, string>();
  let i = 0;
  for (; parts[i]?.startsWith(":"); i += 2) {
    const mode = parts[i]!.split(" ")[1];
    const path = parts[i + 1];
    if (mode === undefined || !path) throw shape();
    modes.set(path, mode);
  }
  const changes = parts.slice(i).map((part): Change => {
    const fields = /^(?:\d+\t(\d+)|-\t-)\t([\s\S]+)$/.exec(part);
    const mode = fields && modes.get(fields[2]!);
    if (!fields || mode === undefined || mode === null) throw shape();
    return { path: fields[2]!, mode, removed: fields[1] === undefined ? undefined : Number(fields[1]) };
  });
  if (changes.length !== modes.size) throw shape();
  return changes;
}

// A symlink (120000) or a submodule (160000) is refused even under src/.
const ALLOWED_MODES = new Set(["100644", "100755", "000000"]);

const under = (path: string, dir: string) => path.startsWith(`${dir}/`);

const inScope = (path: string) =>
  path === "README.md" ||
  under(path, "src") ||
  under(path, "tests") ||
  (under(path, "docs") && !under(path, "docs/design"));

const hasHiddenSegment = (path: string) => path.split("/").some((segment) => segment.startsWith("."));

// The source files an open pull request changes too. Generated files are left
// out: they follow from the others, and Devin does not write them.
export function collisions(changes: Change[], openFiles: string[]): string[] {
  const open = new Set(openFiles);
  return changes
    .map((change) => change.path)
    .filter((path) => under(path, "src") && !under(path, "src/api/gen") && open.has(path));
}

export function problems(changes: Change[]): string[] {
  const found: string[] = [];
  for (const { path, mode, removed } of changes) {
    // One path gives at most one problem, so the checks are exclusive.
    if (!inScope(path)) {
      found.push(`${path} is outside the allowed paths: only src/, tests/, docs/ except docs/design/, and README.md`);
    } else if (hasHiddenSegment(path)) {
      found.push(`${path} has a path segment starting with "."`);
    } else if (!ALLOWED_MODES.has(mode)) {
      found.push(`${path} has mode ${mode}; only regular files and deletions may change`);
    } else if (removed === undefined) {
      found.push(`${path} is a binary file`);
    } else if (under(path, "tests") && (removed > 0 || mode === "000000")) {
      // Tonight's run still tests against the old copy, but tomorrow's would
      // test against the weakened one.
      found.push(`${path} loses or changes ${removed} existing lines; under tests/ lines and files may only be added`);
    }
  }
  if (!changes.some((change) => under(change.path, "src"))) {
    found.push("the change touches nothing under src/");
  }
  return found;
}

if (import.meta.main) {
  const found = problems(parseDiff(readFileSync(process.argv[2]!, "utf8")));
  for (const problem of found) console.log(`::error::${problem}`);
  if (found.length > 0) process.exitCode = 1;
}
