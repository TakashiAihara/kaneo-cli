import { expect, test } from "bun:test";
import { candidates, type ListedComment, type ListedIssue, trustedComments } from "../../scripts/devin-issue/pick";

const issue = (number: number, over: Partial<ListedIssue> = {}, ...labels: string[]): ListedIssue => ({
  number,
  title: `issue ${number}`,
  body: "",
  author: { login: "alice" },
  labels: (labels.length > 0 ? labels : ["effort/small"]).map((name) => ({ name })),
  ...over,
});
const numbers = (issues: ListedIssue[], prs: { title: string; body: string }[] = []) =>
  candidates(issues, prs, "alice").map((i) => i.number);

test("takes small issues and devin-review ones, and leaves the rest", () => {
  expect(
    numbers([issue(1), issue(2, {}, "type/bug"), issue(3, {}, "effort/medium"), issue(4, {}, "devin-review")]),
  ).toEqual([4, 1]);
});

test("takes only the owner's issues, and the bot's only with the devin-review label", () => {
  const bot = { author: { login: "app/github-actions" } };
  expect(
    numbers([
      issue(1, { author: { login: "mallory" } }),
      issue(2, { author: { login: "mallory" } }, "devin-review", "effort/small"),
      issue(3, bot),
      issue(4, bot, "devin-review"),
      issue(5, { author: { login: "app/other-bot" } }, "devin-review"),
    ]),
  ).toEqual([4]);
});

test.each([
  "status/needs-discussion",
  "status/blocked",
  "status/in-progress",
  "needs/information",
  "type/test",
  "type/documentation",
  "type/chore",
])("leaves an issue labelled %s", (label) => {
  expect(numbers([issue(1, {}, "effort/small", label), issue(2)])).toEqual([2]);
});

test("leaves an issue an open pull request mentions, and is not misled by a longer number", () => {
  const prs = [
    { title: "fix: a thing (#1)", body: "" },
    { title: "feat: b", body: "Closes #22.\nSee #300" },
  ];
  expect(numbers([issue(1), issue(2), issue(22), issue(30), issue(300)], prs)).toEqual([30, 2]);
});

test("orders by priority, then newest first", () => {
  expect(
    numbers([
      issue(1, {}, "effort/small", "priority/low"),
      issue(2, {}, "effort/small", "priority/critical"),
      issue(3, {}, "effort/small", "priority/medium"),
      issue(4, {}, "effort/small", "priority/high"),
      issue(5, {}, "effort/small", "priority/medium"),
      issue(6),
    ]),
  ).toEqual([2, 4, 5, 3, 1, 6]);
});

test("the highest of several priorities counts", () => {
  expect(
    numbers([
      issue(1, {}, "effort/small", "priority/low", "priority/high"),
      issue(2, {}, "effort/small", "priority/medium"),
    ]),
  ).toEqual([1, 2]);
});

test("a devin-review issue without a priority is ranked by the severity in its body", () => {
  const body = (severity: string) => ({ body: `text\n\n- 場所: x\n- 重要度: ${severity}\n- モデル: m` });
  expect(
    numbers([
      issue(1, body("high"), "devin-review"),
      issue(2, body("low"), "devin-review"),
      issue(3, {}, "effort/small", "priority/medium"),
      issue(4, body("high"), "effort/small"),
      issue(5, body("high"), "devin-review", "priority/low"),
    ]),
  ).toEqual([1, 3, 5, 2, 4]);
});

test("an issue of another repository does not take the one with its number", () => {
  expect(numbers([issue(1), issue(2)], [{ title: "", body: "see kaneo-cli#1, a/b#1, and (#2)" }])).toEqual([1]);
});

test("only the owner's comments and this workflow's own are read", () => {
  const comment = (body: string, login: string, type: string, author_association: string): ListedComment => ({
    body,
    author_association,
    user: { login, type },
  });
  const marked = "a question\n<!-- devin-issue -->";
  expect(
    trustedComments([
      comment("owner", "alice", "User", "OWNER"),
      comment("stranger", "mallory", "User", "NONE"),
      comment(`forged ${marked}`, "mallory", "User", "CONTRIBUTOR"),
      comment(`user ${marked}`, "github-actions[bot]", "User", "NONE"),
      comment(`bot ${marked}`, "other[bot]", "Bot", "NONE"),
      comment("another workflow", "github-actions[bot]", "Bot", "NONE"),
      comment(marked, "github-actions[bot]", "Bot", "NONE"),
      { body: marked, author_association: "NONE", user: null },
    ]),
  ).toEqual(["owner", marked]);
});
