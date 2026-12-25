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

# Installed by a container that has no key: a package's install script is
# someone else's code. Kept for the later sessions of the run.
cli=$(dirname "$LOGS")/devin-$DEVIN_VERSION
if [ ! -e "$cli/node_modules/.bin/devin" ]; then
  mkdir -p "$cli"
  docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$cli:/cli" "$image" \
    npm install --prefix /cli --no-audit --no-fund "devin@$DEVIN_VERSION" > "$session/npm.log" 2>&1 \
    || { cat "$session/npm.log"; echo "::error::could not install devin@$DEVIN_VERSION"; exit 1; }
fi

# Devin runs the hooks and MCP servers a repository's .devin names, next to the
# key, and no deny rule stops that. An earlier turn, or code the checks ran,
# could have left one in this copy.
find "$repo" -name .devin -not -path "$repo/node_modules/*" -prune -exec rm -rf {} +

read -r -d '' inner <<'EOF' || true
# Handed back on every way out, so the caller, running as another user, can
# read and remove what root wrote. The exit status stays the script's own.
# node_modules is mounted read-only and stays the caller's.
trap 'chown -R "$3:$4" /devin-home; [ "$5" = ro ] || find /repo -path /repo/node_modules -prune -o -exec chown -h "$3:$4" {} +' EXIT
credentials=/devin-home/.local/share/devin/credentials.toml
# In a shell variable, not exported: a file or an environment could be read.
kept=$(cat "$credentials")
# One deadline for all attempts, so a turn has a length the caller can plan on.
end=$((SECONDS + 2400))
for attempt in 1 2 3; do
  rc=0
  : > /devin-home/out/stderr.log
  printf '%s\n' "$kept" > "$credentials"
  # Devin reads the key once, at the start. Its read and grep tools reach the
  # whole container, so the file is gone before the model's first turn.
  (
    until grep -q "You're all set" /devin-home/out/stderr.log; do sleep 0.1; done
    rm -f "$credentials"
  ) & watcher=$!
  timeout -k 30 $((end - SECONDS)) /cli/node_modules/.bin/devin --process-model in-process -p --respect-workspace-trust false --permission-mode "$2" --model "$1" --prompt-file /devin-home/prompt.md \
    < /dev/null > /devin-home/out/reply.md 2> /devin-home/out/stderr.log || rc=$?
  kill "$watcher" 2> /dev/null || true
  # The login banner names the account by its mail address, and the log of a
  # public repository is public.
  sed -i '/Logged in as/d' /devin-home/out/stderr.log
  echo "devin attempt $attempt: exit $rc after ${SECONDS}s"
  case "$rc" in
    124 | 137) echo "::warning::Devin ran into the 40 minute limit"; : > /devin-home/out/reply.md; exit 0 ;;
  esac
  [ "$rc" = 0 ] && [ -s /devin-home/out/reply.md ] && exit 0
  grep -qF 'The model ended its turn without a response' /devin-home/out/stderr.log || break
  if [ "$attempt" = 3 ] || [ $((end - SECONDS)) -lt 60 ]; then
    echo "::warning::Devin gave no reply in $attempt attempts"
    : > /devin-home/out/reply.md
    exit 0
  fi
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
  -v "$cli:/cli:ro" \
  -v "$home:/devin-home" \
  -e HOME=/devin-home -e XDG_CONFIG_HOME=/devin-home/.config -e XDG_DATA_HOME=/devin-home/.local/share \
  -w /repo "$image" bash -c "$inner" bash "$MODEL" "$permission" "$(id -u)" "$(id -g)" "$mount" || rc=$?

cp "$prompt" "$session/prompt.md"
cp -R "$home/out/." "$session/"
for f in "$home"/.local/share/devin/cli/sessions.db*; do
  if [ -e "$f" ]; then cp "$f" "$session/"; fi
done
[ "$rc" = 0 ] || exit 1
cp "$home/out/reply.md" "$reply"
