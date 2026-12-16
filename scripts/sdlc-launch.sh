#!/bin/sh
# Start the sdlc agent orchestrator for this repository with the bundle that
# .sdlc/binding.json pins, and with every configurable model set to sonnet.
#
# The models are passed as launch options because sdlc does not accept the
# `planner` and `advisor` keys in the committed .sdlc/config.json (they are
# machine-scope keys there); launch options are the highest configuration layer.
#
# Usage: scripts/sdlc-launch.sh [launch.mjs options, e.g. --trust, --dry-run, --take-over]
set -eu

root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
id=$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).sdlc.id)' "$root/.sdlc/binding.json")
launch="${SDLC_HOME:-$HOME/.sdlc}/$id/scripts/launch.mjs"

if [ ! -f "$launch" ]; then
  echo "sdlc-launch: bundle $id is not installed; run: eval \"\$(node scripts/init.mjs)\"" >&2
  exit 1
fi

exec node "$launch" --repository "$root" \
  --planner-model sonnet \
  --planner-upgrade-model sonnet \
  --advisor sonnet \
  "$@"
