import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const KEY = "cog_FAKE-key_0123456789";
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "devin-sh-"));
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "repo"));
  writeFileSync(join(dir, "prompt.md"), "the prompt");
  // Stands in for the container: keeps its arguments, and answers from the home
  // it was given the way Devin would.
  writeFileSync(
    join(dir, "bin", "docker"),
    `#!/bin/bash
printf '%s\\n' "$@" > "${dir}/argv"
for a in "$@"; do case "$a" in *:/devin-home) home="\${a%:/devin-home}" ;; esac; done
cp "$home/.config/devin/config.json" "${dir}/config.json"
cp "$home/.local/share/devin/credentials.toml" "${dir}/seen-credentials"
echo "the reply" > "$home/out/reply.md"
exit "\${FAKE_EXIT:-0}"
`,
  );
  chmodSync(join(dir, "bin", "docker"), 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = (mode: string, env: Record<string, string> = {}) => {
  const r = Bun.spawnSync(
    [
      join(import.meta.dir, "../../scripts/devin-issue/devin.sh"),
      mode,
      join(dir, "repo"),
      join(dir, "prompt.md"),
      join(dir, "reply.md"),
    ],
    {
      env: {
        PATH: `${join(dir, "bin")}:${process.env.PATH}`,
        TMPDIR: dir,
        DEVIN_API_KEY: ` ${KEY}\n`,
        MODEL: "m",
        DEVIN_VERSION: "1.2.3",
        LOGS: join(dir, "logs"),
        ...env,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  return { exit: r.exitCode, output: r.stdout.toString() + r.stderr.toString() };
};
const logged = () =>
  readdirSync(join(dir, "logs"), { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) => readFileSync(join(f.parentPath, f.name), "utf8"))
    .join("\n");

test("the key reaches the container's home and nothing else", () => {
  const r = run("implement");
  expect(r).toMatchObject({ exit: 0 });
  expect(readFileSync(join(dir, "seen-credentials"), "utf8")).toContain(`windsurf_api_key = "${KEY}"\n`);
  expect(readFileSync(join(dir, "reply.md"), "utf8")).toBe("the reply\n");
  expect(logged()).toContain("the prompt");
  for (const text of [r.output, logged(), readFileSync(join(dir, "argv"), "utf8")]) expect(text).not.toContain(KEY);
});

test("only GitHub Actions is told what to mask", () => {
  expect(run("review", { GITHUB_ACTIONS: "true" }).output).toBe(`::add-mask::${KEY}\n`);
});

test.each(["", "  ", 'cog_a"b', "cog_a b\ncog_c;d"])("a key like %p is refused without printing it", (key) => {
  const r = run("implement", { DEVIN_API_KEY: key, GITHUB_ACTIONS: "true" });
  expect(r.exit).toBe(1);
  expect(r.output).toContain("::error::");
  if (key.trim() !== "") expect(r.output).not.toContain("cog_a");
});

test("Devin never gets a shell, and the reviewer can change nothing", () => {
  run("implement");
  const implement = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).permissions.deny;
  expect(implement).toContain("exec");
  expect(implement).not.toContain("edit");
  expect(readFileSync(join(dir, "argv"), "utf8")).toContain(`${join(dir, "repo")}:/repo:rw\n`);
  run("review");
  const review = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).permissions.deny;
  for (const tool of ["exec", "edit", "write"]) expect(review).toContain(tool);
  expect(readFileSync(join(dir, "argv"), "utf8")).toContain(`${join(dir, "repo")}:/repo:ro\n`);
});

test("a container that fails exits 1 and leaves no reply", () => {
  expect(run("implement", { FAKE_EXIT: "9" }).exit).toBe(1);
  expect(() => readFileSync(join(dir, "reply.md"))).toThrow();
});
