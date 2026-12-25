import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { Outcome } from "./work";

// Turns the recorded outcomes into issue comments and labels. An implemented
// issue is left alone unless the verify job failed: the change passed in the
// working copy but not from a clean checkout, which a person has to see.
//
//   VERIFY=<verify job result> RUN_URL=<run url> bun scripts/devin-issue/report.ts <outcomes-file>

const headline = (outcome: Outcome): string => {
  switch (outcome.status) {
    case "implemented":
      return "変更は作業コピーでは検証を通過しましたが、クリーンなチェックアウトからの検証に失敗しました。";
    case "needs_decision":
      return "実装に必要な判断が不足しているため、今回は対応を保留しました。";
    case "not_reproducible":
      return "報告された動作を再現できなかったため、今回は対応を保留しました。";
    case "blocked":
      return "オープンなプルリクエストが同じファイルを変更しているため、今回は対応を保留しました。";
    case "failed":
      return "自動での対応を断念しました。";
  }
};

export function actions(
  outcomes: Outcome[],
  verify: string,
  runUrl: string,
): { issue: number; label: string; comment: string }[] {
  const out: { issue: number; label: string; comment: string }[] = [];
  for (const outcome of outcomes) {
    if (outcome.status === "implemented" && verify !== "failure") continue;
    const label = outcome.status === "blocked" ? "status/blocked" : "status/needs-discussion";
    // The text is written by Devin: "@" would notify someone and "<!--" could
    // smuggle a marker into the comment, so both are escaped before posting.
    const text = outcome.text.replaceAll("@", "&#64;").replaceAll("<!--", "&lt;!--").slice(0, 20000);
    const comment = `${headline(outcome)}\n\n${text}\n\nRun: ${runUrl}\n\nコメントで回答してこのラベルを外すと、再度自動対応の対象に戻ります。\n\n<!-- devin-issue -->\n`;
    out.push({ issue: outcome.issue, label, comment });
  }
  return out;
}

const OutcomeFile = z.array(
  z.object({
    issue: z.number().int(),
    status: z.enum(["implemented", "needs_decision", "not_reproducible", "blocked", "failed"]),
    text: z.string(),
    title: z.string().optional(),
  }),
);

const main = () => {
  const outcomesPath = process.argv[2];
  if (outcomesPath === undefined) throw new Error("usage: bun scripts/devin-issue/report.ts <outcomes-file>");
  const verify = process.env.VERIFY ?? "";
  const runUrl = process.env.RUN_URL ?? "";
  if (verify === "" || runUrl === "") throw new Error("VERIFY and RUN_URL must be set");
  const outcomes = OutcomeFile.parse(JSON.parse(readFileSync(outcomesPath, "utf8")));

  const list = actions(outcomes, verify, runUrl);
  if (list.length === 0) return;

  const dir = mkdtempSync(join(tmpdir(), "devin-issue-"));
  let failed = false;
  try {
    for (const action of list) {
      const bodyPath = join(dir, `${action.issue}.md`);
      writeFileSync(bodyPath, action.comment);
      const calls = [
        ["issue", "comment", String(action.issue), "--body-file", bodyPath],
        ["issue", "edit", String(action.issue), "--add-label", action.label],
      ];
      for (const args of calls) {
        const run = Bun.spawnSync(["gh", ...args], { stdio: ["inherit", "inherit", "inherit"] });
        if (run.exitCode !== 0) {
          failed = true;
          console.error(`gh ${args.join(" ")} failed with exit code ${run.exitCode}`);
          // A label without the comment would take the issue out of the pool
          // without saying why.
          break;
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (failed) process.exitCode = 1;
};

if (import.meta.main) {
  try {
    main();
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
