#!/usr/bin/env bash
# devin.sh <implement|review> <repo dir> <prompt file> <reply file>
#
# One Devin session in a container that holds the repository copy and the key,
# and nothing else. Devin gets no shell: the key is a file it could print, and
# so could any package a test loads. An empty reply file with exit 0 means
# Devin ran and gave no answer; exit 1 means it could not run.
#
# Env: DEVIN_API_KEY, MODEL, DEVIN_VERSION, and LOGS, a directory that keeps
# each session's database and output.
set -euo pipefail

mode=$1 repo=$2 prompt=$3 reply=$4
# A tag can be moved; the digest cannot, so the image the key goes into stays
# the one that was looked up.
image=node:22@sha256:9e8b1147e80ab337b0f2f41bfac690fea276ca07260da6131096cee403152d63

case "$mode" in
  implement) deny='' mount=rw permission=accept-edits ;;
  review) deny='"edit", "write",' mount=ro permission=auto ;;
  *) echo "usage: devin.sh <implement|review> <repo dir> <prompt file> <reply file>" >&2; exit 2 ;;
esac

key=$(printf '%s' "$DEVIN_API_KEY" | tr -d ' \t\r\n')
if [ -z "$key" ] || [ -n "$(printf '%s' "$key" | LC_ALL=C tr -d 'A-Za-z0-9_-')" ]; then
  echo "::error::DEVIN_API_KEY must hold a Devin personal access token: letters, digits, - and _ only"
  exit 1
fi
# The trimmed key can differ from the registered secret, which is what GitHub
# masks. After the check, so a refused value is never echoed. Only there: any
# other place this runs would print the key instead of hiding it.
if [ "${GITHUB_ACTIONS:-}" = true ]; then echo "::add-mask::$key"; fi

umask 077
mkdir -p "$LOGS"
session=$(mktemp -d "$LOGS/$mode-XXXXXX")
home=$(mktemp -d)
trap 'rm -rf "$home"' EXIT
mkdir -p "$home/.local/share/devin" "$home/.config/devin" "$home/out"
printf 'windsurf_api_key = "%s"\napi_server_url = "https://server.codeium.com"\ndevin_webapp_host = "app.devin.ai"\ndevin_api_url = "https://api.devin.ai"\n' "$key" > "$home/.local/share/devin/credentials.toml"
cp "$prompt" "$home/prompt.md"
cat > "$home/.config/devin/config.json" <<EOF
{
  "auto_update": false,
  "subagents_enabled": false,
  "read_config_from": {
    "claude": false, "cursor": false, "windsurf": false, "copilot": false, "codex": false,
    "kiro": false, "opencode": false, "zed": false, "agents_standard": false, "cloud": false
  },
  "permissions": {
    "deny": [
      $deny
      "exec", "Fetch(https://*)", "Fetch(http://*)", "mcp__*", "Read(/devin-home/**)",
      "web_search", "webfetch", "browser_preview", "read_page_content",
      "run_subagent", "read_subagent", "add_workspace_directory", "request_scope",
      "mcp_call_tool", "mcp_list_servers", "mcp_list_tools", "mcp_read_resource",
      "notebook_edit", "write_to_process", "kill_shell", "skill"
    ]
  }
}
EOF

read -r -d '' inner <<'EOF' || true
# Handed back on every way out, so the caller, running as another user, can
# read and remove what root wrote. The exit status stays the script's own.
# node_modules is mounted read-only and stays the caller's.
trap 'chown -R "$4:$5" /devin-home; [ "$6" = ro ] || find /repo -path /repo/node_modules -prune -o -exec chown -h "$4:$5" {} +' EXIT
npm install -g "devin@$2" > /devin-home/out/npm.log 2>&1 || { cat /devin-home/out/npm.log; echo "::error::could not install devin@$2"; exit 1; }
for attempt in 1 2 3; do
  rc=0
  timeout -k 30 40m devin --process-model in-process -p --respect-workspace-trust false --permission-mode "$3" --model "$1" --prompt-file /devin-home/prompt.md \
    < /dev/null > /devin-home/out/reply.md 2> /devin-home/out/stderr.log || rc=$?
  # The login banner names the account by its mail address, and the log of a
  # public repository is public.
  sed -i '/Logged in as/d' /devin-home/out/stderr.log
  echo "devin attempt $attempt: exit $rc"
  case "$rc" in
    124 | 137) echo "::warning::Devin ran into the 40 minute limit"; : > /devin-home/out/reply.md; exit 0 ;;
  esac
  [ "$rc" = 0 ] && [ -s /devin-home/out/reply.md ] && exit 0
  grep -qF 'The model ended its turn without a response' /devin-home/out/stderr.log || break
  if [ "$attempt" = 3 ]; then echo "::warning::Devin gave no reply in 3 attempts"; : > /devin-home/out/reply.md; exit 0; fi
done
tail -n 30 /devin-home/out/stderr.log
echo "::error::Devin could not run (exit $rc)"
exit 1
EOF

rc=0
# node_modules is not part of the change, so an edit there must not reach the
# checks either. No runner variable is passed on.
docker run --rm \
  -v "$repo:/repo:$mount" \
  -v "$repo/node_modules:/repo/node_modules:ro" \
  -v "$home:/devin-home" \
  -e HOME=/devin-home -e XDG_CONFIG_HOME=/devin-home/.config -e XDG_DATA_HOME=/devin-home/.local/share \
  -w /repo "$image" bash -c "$inner" bash "$MODEL" "$DEVIN_VERSION" "$permission" "$(id -u)" "$(id -g)" "$mount" || rc=$?

cp "$prompt" "$session/prompt.md"
cp -R "$home/out/." "$session/"
for f in "$home"/.local/share/devin/cli/sessions.db*; do
  if [ -e "$f" ]; then cp "$f" "$session/"; fi
done
[ "$rc" = 0 ] || exit 1
cp "$home/out/reply.md" "$reply"
