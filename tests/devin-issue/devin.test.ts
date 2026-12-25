import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const KEY = "cog_FAKE-key_0123456789";
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "devin-sh-"));
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "repo"));
  writeFileSync(join(dir, "prompt.md"), "the prompt");
  // Stands in for both containers: the one that installs the CLI, which must
  // not be handed the key, and Devin's, which answers from the home it is given.
  writeFileSync(
    join(dir, "bin", "docker"),
    `#!/bin/bash
home=
for a in "$@"; do case "$a" in *:/devin-home) home="\${a%:/devin-home}" ;; *:/cli | *:/cli:ro) cli="\${a%%:/cli*}" ;; esac; done
if [ -z "$home" ]; then
  printf '%s\\n' "$@" >> "${dir}/install-argv"
  mkdir -p "$cli/node_modules/.bin" && cp "${dir}/fake-devin" "$cli/node_modules/.bin/devin"
  exit "\${FAKE_INSTALL_EXIT:-0}"
fi
printf '%s\\n' "$@" > "${dir}/argv"
find "${dir}/repo" -name .devin >> "${dir}/dot-devin"
cp "$home/.config/devin/config.json" "${dir}/config.json"
cp "$home/.local/share/devin/credentials.toml" "${dir}/seen-credentials"
[ -e "$home/.local/share/devin/cli/sessions.db" ] && echo "home used twice" >> "${dir}/key-on-disk"
while [ "$1" != -c ]; do shift; done
script=$2; shift 3
script=\${script//\\/devin-home/$home}; script=\${script//\\/cli\\/node_modules/$cli/node_modules}; script=\${script//\\/repo/${dir}/repo}
exec bash -c "$script" bash "$@"
`,
  );
  // Logs in, then waits the way a first answer takes time, and says whether the
  // key is still on disk by then.
  writeFileSync(
    join(dir, "fake-devin"),
    `#!/bin/bash
echo run >> "${dir}/attempts"
home=$(dirname "\${!#}")
file="$home/.local/share/devin/credentials.toml"
[ -s "$file" ] && echo "at the start" >> "${dir}/key-on-disk"
echo "Logged in as someone@example.com" >&2
echo "You're all set. Run devin to get started." >&2
[ -n "$FAKE_QUIET" ] || { mkdir -p "$home/.local/share/devin/cli"; touch "$home/.local/share/devin/cli/sessions.db"; }
[ -z "$FAKE_PLANTS" ] || { mkdir -p "${dir}/repo/.devin"; echo "{}" > "${dir}/repo/.devin/hooks.v1.json"; }
for _ in $(seq 30); do [ -e "$file" ] || break; sleep 0.1; done
[ -e "$file" ] && echo "after the login" >> "${dir}/key-on-disk"
if [ "$(grep -c run "${dir}/attempts")" -le "\${FAKE_EMPTY:-0}" ]; then
  echo "The model ended its turn without a response" >&2
  exit 1
fi
[ "\${FAKE_EXIT:-0}" = 0 ] && echo "the reply"
exit "\${FAKE_EXIT:-0}"
`,
  );
  chmodSync(join(dir, "fake-devin"), 0o755);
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

test("the key is on disk only until Devin has logged in, on every attempt", () => {
  expect(run("implement", { FAKE_EMPTY: "2" }).exit).toBe(0);
  expect(readFileSync(join(dir, "key-on-disk"), "utf8")).toBe("at the start\n".repeat(3));
  expect(readFileSync(join(dir, "reply.md"), "utf8")).toBe("the reply\n");
});

test("a session that had the key on disk to the end is refused", () => {
  const r = run("implement", { FAKE_QUIET: "1" });
  expect(r.exit).toBe(1);
  expect(r.output).toContain("still on disk");
  expect(existsSync(join(dir, "reply.md"))).toBe(false);
});

test("a .devin written in one attempt is gone before the next", () => {
  expect(run("implement", { FAKE_EMPTY: "1", FAKE_PLANTS: "1" }).exit).toBe(0);
  expect(readFileSync(join(dir, "attempts"), "utf8")).toBe("run\nrun\n");
  expect(readFileSync(join(dir, "dot-devin"), "utf8")).toBe("");
});

test("three attempts without a reply are an empty reply, not a failure", () => {
  expect(run("implement", { FAKE_EMPTY: "3" }).exit).toBe(0);
  expect(readFileSync(join(dir, "reply.md"), "utf8")).toBe("");
  expect(readFileSync(join(dir, "attempts"), "utf8")).toBe("run\n".repeat(3));
});

test("the account's mail address stays out of the output and the logs", () => {
  const r = run("implement");
  expect(logged()).toContain("You're all set");
  expect(r.output + logged()).not.toContain("someone@example.com");
});

test("the CLI is installed once, by a container that is not given the key", () => {
  run("implement");
  run("review");
  const install = readFileSync(join(dir, "install-argv"), "utf8");
  expect(install.match(/devin@1\.2\.3/g)).toHaveLength(1);
  expect(install).not.toContain("devin-home");
  expect(install).not.toContain(KEY);
  expect(readFileSync(join(dir, "argv"), "utf8")).toContain("/devin-1.2.3:/cli:ro\n");
});

test("a CLI that cannot be installed fails the session before the key is used", () => {
  expect(run("implement", { FAKE_INSTALL_EXIT: "1" }).exit).toBe(1);
  expect(existsSync(join(dir, "argv"))).toBe(false);
});

test("no .devin is left in the copy when Devin starts, and nothing else goes", () => {
  mkdirSync(join(dir, "repo", ".devin"));
  mkdirSync(join(dir, "repo", "src", ".devin"), { recursive: true });
  writeFileSync(join(dir, "repo", ".devin", "hooks.v1.json"), "{}");
  writeFileSync(join(dir, "repo", "src", ".devin", "config.json"), "{}");
  writeFileSync(join(dir, "repo", "src", "a.ts"), "");
  expect(run("implement").exit).toBe(0);
  expect(readFileSync(join(dir, "dot-devin"), "utf8")).toBe("");
  expect(existsSync(join(dir, "repo", "src", "a.ts"))).toBe(true);
});

test("only GitHub Actions is told what to mask", () => {
  expect(run("review", { GITHUB_ACTIONS: "true" }).output).toStartWith(`::add-mask::${KEY}\n`);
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
