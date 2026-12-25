#!/usr/bin/env bash
# check.sh <base dir> <work dir> <log file>
#
# Formats and regenerates the work copy, records its new goldens, and checks
# it. Exit 0 when everything holds, 1 when the change is at fault (the log says
# how), 2 when the checks themselves could not run. base is an untouched export
# of main with node_modules.
#
# Everything runs in a container with no network and no credentials: this is
# code a model wrote, started without anyone having read it.
set -euo pipefail

base=$1 work=$2 log=$3
image=node:22@sha256:9e8b1147e80ab337b0f2f41bfac690fea276ca07260da6131096cee403152d63
bun=$(readlink -f "$(command -v bun)")
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
: > "$log"
docker image inspect "$image" > /dev/null 2>&1 || docker pull -q "$image" > /dev/null || exit 2

# core=0: a parity scenario kills a process with SIGSEGV, and a core file left
# in its directory is a difference from the golden.
run() {
  docker run --rm --init --network none --ulimit core=0 --user "$(id -u):$(id -g)" -e HOME=/tmp \
    -v "$1:/repo" -v "$base/node_modules:/repo/node_modules:ro" -v "$bun:/usr/local/bin/bun:ro" \
    -w /repo "$image" bash -c "$2" > "$3" 2>&1
}
# docker's own failures are 125 to 127; they say nothing about the change.
verdict() {
  if [ "$1" -ge 125 ] && [ "$1" -le 127 ]; then cat "$2"; exit 2; fi
}
report() {
  { echo "## $1"; echo; grep -v '^(pass)' "$2" | tail -n 150; echo; } >> "$log"
}
copy() {
  mkdir "$tmp/$1"
  tar -C "$2" --exclude=./node_modules -cf - . | tar -C "$tmp/$1" -xf -
  mkdir -p "$tmp/$1/node_modules"
}

rc=0
run "$work" 'bun run generate && bun run fmt && bun run typecheck && bun run lint && bun run knip' "$tmp/quick.log" || rc=$?
verdict "$rc" "$tmp/quick.log"
if [ "$rc" != 0 ]; then
  report "generate, fmt, typecheck, lint or knip failed" "$tmp/quick.log"
  cat "$log"
  exit 1
fi

copy new "$work"
copy old-tests "$work"
rm -rf "$tmp/old-tests/tests"
cp -a "$base/tests" "$tmp/old-tests/tests"

# Recording runs every scenario, so it is left out when no scenario changed: a
# golden that would differ then fails against main's goldens below.
record='bun run parity:record && '
if diff -rq --exclude=golden "$base/tests/parity" "$work/tests/parity" > /dev/null; then record=''; fi

# At the same time: each takes minutes and has a copy of its own.
run "$tmp/new" "${record}bun test" "$tmp/new.log" & new=$!
run "$tmp/old-tests" 'bun test' "$tmp/old-tests.log" & old=$!
new_rc=0; wait "$new" || new_rc=$?
old_rc=0; wait "$old" || old_rc=$?
verdict "$new_rc" "$tmp/new.log"
verdict "$old_rc" "$tmp/old-tests.log"
if [ "$old_rc" != 0 ]; then
  report "the tests and goldens of main fail against the changed source, so it alters behaviour they pin" "$tmp/old-tests.log"
fi
if [ "$new_rc" != 0 ]; then
  report "the tests of the changed copy fail" "$tmp/new.log"
else
  # Only the goldens come back: nothing else the tests wrote belongs to the change.
  rm -rf "$work/tests/parity/golden"
  cp -a "$tmp/new/tests/parity/golden" "$work/tests/parity/golden"
fi

if [ ! -s "$log" ]; then
  copy old-source "$base"
  rm -rf "$tmp/old-source/tests"
  cp -a "$work/tests" "$tmp/old-source/tests"
  rc=0
  run "$tmp/old-source" 'bun test --bail' "$tmp/old-source.log" || rc=$?
  verdict "$rc" "$tmp/old-source.log"
  if [ "$rc" = 0 ]; then
    { echo "## no test fails without the change"; echo; echo "Every test of the changed copy also passes on the source of main. Add one that fails there."; } >> "$log"
  fi
fi

cat "$log"
[ ! -s "$log" ]
