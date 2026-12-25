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
homes=$(mktemp -d)
trap 'rm -rf "$homes"' EXIT
cp "$prompt" "$session/prompt.md"

# Installed by a container that has no key: a package's install script is
# someone else's code. Kept for the later sessions of the run.
cli=$(dirname "$LOGS")/devin-$DEVIN_VERSION
if [ ! -e "$cli/node_modules/.bin/devin" ]; then
  mkdir -p "$cli"
  docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$cli:/cli" "$image" \
    npm install --prefix /cli --no-audit --no-fund "devin@$DEVIN_VERSION" > "$session/npm.log" 2>&1 \
    || { cat "$session/npm.log"; echo "::error::could not install devin@$DEVIN_VERSION"; exit 1; }
fi

read -r -d '' inner <<'EOF' || true
# Handed back on every way out, so the caller, running as another user, can
# read and remove what root wrote. The exit status stays the script's own.
# node_modules is mounted read-only and stays the caller's.
trap 'chown -R "$3:$4" /devin-home; [ "$5" = ro ] || find /repo -path /repo/node_modules -prune -o -exec chown -h "$3:$4" {} +' EXIT
key_file=/devin-home/.local/share/devin/credentials.toml
: > /devin-home/out/stderr.log
# Devin's read and grep tools reach the whole container, so the key goes as soon
# as it was used: a second after the session database appears. On 3000.17.27
# that was 1.7 s after the start, and a model told to read the file at once
# asked for it after 4 s and found nothing (3 of 3 runs).
(
  until [ -e /devin-home/.local/share/devin/cli/sessions.db ]; do sleep 0.1; done
  sleep 1
  rm -f "$key_file"
) & watcher=$!
rc=0
timeout -k 30 "$6" /cli/node_modules/.bin/devin --process-model in-process -p --respect-workspace-trust false --permission-mode "$2" --model "$1" --prompt-file /devin-home/prompt.md \
  < /dev/null > /devin-home/out/reply.md 2> /devin-home/out/stderr.log || rc=$?
kill "$watcher" 2> /dev/null || true
# The login banner names the account by its mail address, and the log of a
# public repository is public.
sed -i '/Logged in as/d' /devin-home/out/stderr.log
exit "$rc"
EOF

# One deadline for all attempts, so a turn has a length the caller can plan on.
end=$((SECONDS + 2400))
for attempt in 1 2 3; do
  # A new home each time: the last one's session database is the sign, above,
  # that Devin is done with the key.
  home=$homes/$attempt
  key_file=$home/.local/share/devin/credentials.toml
  mkdir -p "$home/.local/share/devin" "$home/.config/devin" "$home/out"
  printf 'windsurf_api_key = "%s"\napi_server_url = "https://server.codeium.com"\ndevin_webapp_host = "app.devin.ai"\ndevin_api_url = "https://api.devin.ai"\n' "$key" > "$key_file"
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

  # Devin runs the hooks and MCP servers a repository's .devin names, next to
  # the key, and no deny rule stops that. An earlier session, or code the checks
  # ran, could have left one in this copy.
  find "$repo" -name .devin -not -path "$repo/node_modules/*" -prune -exec rm -rf {} +

  rc=0
  # node_modules is not part of the change, so an edit there must not reach the
  # checks either. No runner variable is passed on.
  docker run --rm \
    -v "$repo:/repo:$mount" \
    -v "$repo/node_modules:/repo/node_modules:ro" \
    -v "$cli:/cli:ro" \
    -v "$home:/devin-home" \
    -e HOME=/devin-home -e XDG_CONFIG_HOME=/devin-home/.config -e XDG_DATA_HOME=/devin-home/.local/share \
    -w /repo "$image" bash -c "$inner" bash "$MODEL" "$permission" "$(id -u)" "$(id -g)" "$mount" "$((end - SECONDS))" || rc=$?
  echo "devin attempt $attempt: exit $rc after ${SECONDS}s"

  mkdir "$session/$attempt"
  cp -R "$home/out/." "$session/$attempt/"
  for f in "$home"/.local/share/devin/cli/sessions.db*; do
    if [ -e "$f" ]; then cp "$f" "$session/$attempt/"; fi
  done

  silent=no
  if grep -qF 'The model ended its turn without a response' "$home/out/stderr.log"; then silent=yes; fi
  if [ "$rc" != 0 ] && [ "$rc" != 124 ] && [ "$rc" != 137 ] && [ "$silent" = no ]; then
    tail -n 30 "$home/out/stderr.log"
    echo "::error::Devin could not run (exit $rc)"
    exit 1
  fi
  # The sign never came, so the model had the key in reach all along, and
  # nothing it did can be used.
  if [ -e "$key_file" ]; then
    echo "::error::the key was still on disk when Devin ended; it may keep its session database elsewhere now"
    exit 1
  fi
  if [ "$rc" = 0 ] && [ -s "$home/out/reply.md" ]; then
    cp "$home/out/reply.md" "$reply"
    exit 0
  fi
  if [ "$silent" = no ] || [ $((end - SECONDS)) -lt 60 ]; then break; fi
done
echo "::warning::Devin gave no reply (exit $rc after ${SECONDS}s)"
: > "$reply"
