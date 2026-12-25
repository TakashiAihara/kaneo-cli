import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let dir: string;
const write = (path: string, text: string) => {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
};
const read = (path: string) => readFileSync(join(dir, path), "utf8");

// A repository small enough to run in milliseconds. src/a.ts lists what the
// source can do; a test file lists what it needs, and fails without it. "load"
// is a file that does not even load. Goldens hold what the source can do.
const FAKE_BUN = `#!/bin/bash
have() { grep -qx "$1" src/a.ts; }
case "$1 $2" in
  "run parity:record") cp src/a.ts "tests/parity/golden/$(cat tests/parity/scenarios.ts).json"; exit 0 ;;
  "run "*) ! have "broken-$2" || { echo "$2 says no"; exit 1; }; exit 0 ;;
esac
shift
[ $# -gt 0 ] || set -- $(find ./tests -name '*.test.ts')
rc=0
for f in "$@"; do
  # The scenario "second" shows everything the source can do; "first" does not.
  case "$f $(cat tests/parity/scenarios.ts)" in
    *"/parity.test.ts second") cmp -s src/a.ts tests/parity/golden/second.json || { echo "(fail) second"; rc=1; } ;;
  esac
  while read -r need; do
    case "$need" in
      load:*) have "\${need#load:}" || { echo "error: \${need#load:} not found"; rc=1; } ;;
      *) if have "$need"; then echo "(pass) $need"; else echo "(fail) $need"; rc=1; fi ;;
    esac
  done < "$f"
done
exit $rc
`;
const FAKE_DOCKER = (at: string) => `#!/bin/bash
[ "$1" != image ] || exit 0
[ -z "$FAKE_DOCKER_EXIT" ] || { echo "docker is down"; exit "$FAKE_DOCKER_EXIT"; }
printf '%s\\n' "$*" >> "${at}/argv"
for a in "$@"; do case "$a" in *:/repo) repo="\${a%:/repo}" ;; esac; done
cd "$repo" && PATH="${at}/inside:$PATH" bash -c "\${!#}"
`;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "check-sh-"));
  write("bin/docker", FAKE_DOCKER(dir));
  write("inside/bun", FAKE_BUN);
  for (const f of ["bin/docker", "inside/bun"]) chmodSync(join(dir, f), 0o755);
  write("base/src/a.ts", "one\n");
  write("base/tests/one.test.ts", "one\n");
  write("base/tests/parity/parity.test.ts", "one\n");
  write("base/tests/parity/scenarios.ts", "first");
  write("base/tests/parity/golden/first.json", "one\n");
  mkdirSync(join(dir, "base/node_modules"));
  cpSync(join(dir, "base"), join(dir, "work"), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const check = (env: Record<string, string> = {}) =>
  Bun.spawnSync(
    [
      join(import.meta.dir, "../../scripts/devin-issue/check.sh"),
      join(dir, "base"),
      join(dir, "work"),
      join(dir, "log"),
    ],
    { env: { PATH: `${join(dir, "bin")}:${process.env.PATH}`, TMPDIR: dir, ...env }, stdout: "pipe", stderr: "pipe" },
  ).exitCode;

test("a change with a test that fails without it passes", () => {
  write("work/src/a.ts", "one\ntwo\n");
  write("work/tests/two.test.ts", "two\n");
  expect(check()).toBe(0);
  expect(read("log")).toBe("");
});

test("every container is cut off from the network and from the clock", () => {
  write("work/src/a.ts", "one\ntwo\n");
  write("work/tests/two.test.ts", "two\n");
  check();
  const runs = read("argv").trim().split("\n");
  expect(runs).toHaveLength(4);
  for (const run of runs) {
    expect(run).toContain("--network none");
    expect(run).toContain("timeout -k 10 20m");
  }
});

test.each([
  ["no new test", {}],
  ["a new test main already passes", { "work/tests/two.test.ts": "one\n" }],
  ["a new test that only fails to load on main", { "work/tests/two.test.ts": "load:two\none\n" }],
])("%s is not enough", (_, files) => {
  write("work/src/a.ts", "one\ntwo\n");
  for (const [path, text] of Object.entries(files)) write(path, text);
  expect(check()).toBe(1);
  expect(read("log")).toContain("no test fails without the change");
});

test("main's tests are run on the new source, even where the change rewrote them", () => {
  write("work/src/a.ts", "two\n");
  write("work/tests/one.test.ts", "two\n");
  write("work/tests/parity/parity.test.ts", "two\n");
  expect(check()).toBe(1);
  expect(read("log")).toContain("the tests and goldens of main fail");
  expect(read("log")).toContain("(fail) one");
});

test("a new test that fails on the new source is reported", () => {
  write("work/src/a.ts", "one\ntwo\n");
  write("work/tests/three.test.ts", "three\n");
  expect(check()).toBe(1);
  expect(read("log")).toContain("the tests of the changed copy fail");
});

test("a new scenario alone counts as a test that fails without the change", () => {
  write("work/src/a.ts", "one\ntwo\n");
  write("work/tests/parity/scenarios.ts", "second");
  expect(check()).toBe(0);
});

test("a failed lint is reported without running the tests", () => {
  write("work/src/a.ts", "one\nbroken-lint\n");
  expect(check()).toBe(1);
  expect(read("log")).toContain("lint says no");
  expect(read("argv").trim().split("\n")).toHaveLength(1);
});

test("a new scenario gets its golden recorded; one written by hand is dropped", () => {
  write("work/src/a.ts", "one\ntwo\n");
  write("work/tests/two.test.ts", "two\n");
  write("work/tests/parity/scenarios.ts", "second");
  write("work/tests/parity/golden/first.json", "by hand");
  write("work/tests/parity/golden/stale.json", "from an earlier turn");
  expect(check()).toBe(0);
  expect(read("work/tests/parity/golden/second.json")).toBe("one\ntwo\n");
  expect(read("work/tests/parity/golden/first.json")).toBe("one\n");
  expect(existsSync(join(dir, "work/tests/parity/golden/stale.json"))).toBe(false);
});

test("docker that cannot run is not the change's fault", () => {
  expect(check({ FAKE_DOCKER_EXIT: "125" })).toBe(2);
});
