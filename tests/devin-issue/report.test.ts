import { expect, test } from "bun:test";
import { actions } from "../../scripts/devin-issue/report";

const url = "https://example.com/run/1";

test("an issue that needs a person gets a comment and a label", () => {
  const got = actions([{ issue: 7, status: "needs_decision", text: "Which name, @bob?" }], "skipped", url);
  expect(got).toHaveLength(1);
  expect(got[0]).toMatchObject({ issue: 7, label: "status/needs-discussion" });
  expect(got[0]!.comment).toContain("Which name, &#64;bob?");
  expect(got[0]!.comment).toContain(url);
  expect(got[0]!.comment).toEndWith("<!-- devin-issue -->\n");
});

test.each([
  ["not_reproducible", "status/needs-discussion"],
  ["failed", "status/needs-discussion"],
  ["blocked", "status/blocked"],
] as const)("%s is labelled %s", (status, label) => {
  expect(actions([{ issue: 7, status, text: "t" }], "skipped", url)[0]!.label).toBe(label);
});

test("an implemented issue is left alone unless its verification failed", () => {
  const outcome = { issue: 7, status: "implemented" as const, text: "t", title: "fix: a" };
  expect(actions([outcome], "success", url)).toEqual([]);
  expect(actions([outcome], "skipped", url)).toEqual([]);
  expect(actions([outcome], "cancelled", url)).toEqual([]);
  expect(actions([outcome], "failure", url)).toMatchObject([{ issue: 7, label: "status/needs-discussion" }]);
});
