import { expect, test } from "bun:test";
import { problems } from "../../scripts/devin-issue/gate";

const file = (path: string, mode = "100644") => ({ path, mode });
const src = file("src/cli/label.ts");

test("a change to source, tests, docs and the README has no problem", () => {
  expect(
    problems(
      [
        src,
        file("tests/unit/label.test.ts"),
        file("docs/glossary.md"),
        file("README.md"),
        file("src/old.ts", "000000"),
      ],
      [],
    ),
  ).toEqual([]);
});

test.each([
  ".github/workflows/ci.yml",
  "package.json",
  "bun.lock",
  "tsconfig.json",
  "scripts/build.ts",
  "openapi/spec.ts",
  "install.sh",
  ".gitignore",
  "src/.devin/config.json",
  "tests/unit/.hidden",
  "srcx/a.ts",
  "docs",
])("%s is refused and named", (path) => {
  const found = problems([src, file(path)], []);
  expect(found).toHaveLength(1);
  expect(found[0]).toContain(path);
});

test.each(["120000", "160000"])("mode %s is refused even under src/", (mode) => {
  const found = problems([src, file("src/link.ts", mode)], []);
  expect(found).toHaveLength(1);
  expect(found[0]).toContain("src/link.ts");
});

test("a change without a source file is refused, an empty one too", () => {
  expect(problems([file("tests/unit/a.test.ts")], [])).toHaveLength(1);
  expect(problems([], [])).toHaveLength(1);
});

test("a source file an open pull request changes is refused, a shared test file is not", () => {
  const found = problems([src, file("tests/parity/scenarios.ts")], ["src/cli/label.ts", "tests/parity/scenarios.ts"]);
  expect(found).toHaveLength(1);
  expect(found[0]).toContain("src/cli/label.ts");
});
