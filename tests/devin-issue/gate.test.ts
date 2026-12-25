import { expect, test } from "bun:test";
import { type Change, collisions, parseDiff, problems } from "../../scripts/devin-issue/gate";

const file = (path: string, over: Partial<Change> = {}): Change => ({ path, mode: "100644", removed: 0, ...over });
const src = file("src/cli/label.ts", { removed: 12 });

test("a change to source, tests, docs and the README has no problem", () => {
  expect(
    problems([
      src,
      file("tests/unit/label.test.ts"),
      file("docs/glossary.md", { removed: 3 }),
      file("README.md", { removed: 1 }),
      file("src/run.sh", { mode: "100755" }),
      file("src/old.ts", { mode: "000000", removed: 9 }),
    ]),
  ).toEqual([]);
});

test.each([
  ".github/workflows/ci.yml",
  "package.json",
  "bunfig.toml",
  "bun.lock",
  "tsconfig.json",
  "scripts/build.ts",
  "openapi/spec.ts",
  "install.sh",
  ".gitignore",
  "docs/design/devin-issue.md",
  "src/.devin/config.json",
  "tests/unit/.hidden",
  "srcx/a.ts",
  "docs",
])("%s is refused and named", (path) => {
  const found = problems([src, file(path)]);
  expect(found).toHaveLength(1);
  expect(found[0]).toContain(path);
});

test.each([
  ["a symlink", { mode: "120000" }],
  ["a submodule", { mode: "160000" }],
  ["a binary file", { removed: undefined }],
])("%s is refused even under src/", (_, over) => {
  const found = problems([src, file("src/link.ts", over)]);
  expect(found).toHaveLength(1);
  expect(found[0]).toContain("src/link.ts");
});

test.each([
  ["a changed line", { removed: 1 }],
  ["a deleted file", { mode: "000000", removed: 4 }],
  ["a deleted empty file", { mode: "000000" }],
])("%s under tests/ is refused", (_, over) => {
  const found = problems([src, file("tests/parity/golden/a.json", over)]);
  expect(found).toHaveLength(1);
  expect(found[0]).toContain("tests/parity/golden/a.json");
});

test("a change without a source file is refused, an empty one too", () => {
  expect(problems([file("tests/unit/a.test.ts")])).toHaveLength(1);
  expect(problems([])).toHaveLength(1);
});

test("only source files a person writes collide with an open pull request", () => {
  const open = ["src/cli/label.ts", "tests/parity/scenarios.ts", "src/api/gen/kaneo.ts", "src/cli/other.ts"];
  expect(collisions([src, file("tests/parity/scenarios.ts"), file("src/api/gen/kaneo.ts")], open)).toEqual([
    "src/cli/label.ts",
  ]);
});

test("parseDiff joins git's two lists, and refuses anything else", () => {
  const sha = "0".repeat(40);
  const raw = (before: string, mode: string, status: string, path: string) =>
    `:${before} ${mode} ${sha} ${sha} ${status}\0${path}\0`;
  expect(parseDiff("")).toEqual([]);
  expect(
    parseDiff(
      raw("000000", "120000", "A", "src/a b.ts") +
        raw("100644", "000000", "D", "src/old.ts") +
        raw("000000", "100644", "A", "src/bin") +
        "1\t0\tsrc/a b.ts\0" +
        "0\t7\tsrc/old.ts\0" +
        "-\t-\tsrc/bin\0",
    ),
  ).toEqual([
    { path: "src/a b.ts", mode: "120000", removed: 0 },
    { path: "src/old.ts", mode: "000000", removed: 7 },
    { path: "src/bin", mode: "100644", removed: undefined },
  ]);
  const one = raw("100644", "100644", "M", "src/a.ts");
  for (const bad of [
    "M\tsrc/a.ts\n",
    one,
    "1\t0\tsrc/a.ts\0",
    `${one}1\t0\tsrc/b.ts\0`,
    `:100644 100644 ${sha} ${sha} M\0`,
  ])
    expect(() => parseDiff(bad)).toThrow("unexpected shape");
});
