import { describe, expect, test } from "bun:test";
import { tasksMarkedIn, type SessionTask } from "../../src/cli/link";

const A: SessionTask = { taskId: "t-a", ref: "ALP#1", title: "a" };
const B: SessionTask = { taskId: "t-b", ref: "BET#1", title: "b" };

describe("tasksMarkedIn", () => {
  // Two sessions on the same task are one candidate, so the check can still
  // pick it rather than calling the issue ambiguous.
  test("TestSessionsOnOneTaskAreOneCandidate", () => {
    const byStamp = new Map([
      ["AAA111", [A]],
      ["AAA222", [A]],
    ]);
    expect(tasksMarkedIn("sid: AAA111\nsid: AAA222", byStamp)).toEqual([A]);
  });

  test("TestMarksOfSessionsOnTwoTasksNameBoth", () => {
    const byStamp = new Map([
      ["AAA111", [A]],
      ["BBB222", [B]],
    ]);
    expect(tasksMarkedIn("sid: AAA111 then sid: BBB222", byStamp)).toEqual([A, B]);
  });

  test("TestABodyWithoutAKnownMarkNamesNoTask", () => {
    expect(tasksMarkedIn("sid: ZZZ999", new Map([["AAA111", [A]]]))).toEqual([]);
    expect(tasksMarkedIn("", new Map([["AAA111", [A]]]))).toEqual([]);
  });
});
