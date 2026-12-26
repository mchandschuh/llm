#!/usr/bin/env bash
# SDLC-REPOSITORY-INIT-SH v1: written and refreshed by `sdlc bind`; do not edit it, a bind replaces it.
# Source it in a terminal at the root of this repository: `. scripts/init.sh [options]` runs `node scripts/init.mjs` with the same
# options and evaluates the shell code that prints, so `sdlc` is on PATH. It holds no sdlc code. See README.md, section "Quick start".
__sdlc_src=0
if [ -n "${ZSH_VERSION:-}" ]; then case ":${ZSH_EVAL_CONTEXT:-}:" in *:file:*) __sdlc_src=1 ;; esac
elif (return 0 2>/dev/null); then __sdlc_src=1; fi
if [ "$__sdlc_src" = 0 ]; then
  case "${1:-}" in -h|--help) printf '%s\n' 'Usage: . scripts/init.sh [options]' '' 'Source this file in a terminal at the root of a bound repository to put sdlc on its PATH.' \
    'The options are those of node scripts/init.mjs --help. See README.md, section "Quick start".'; exit 0 ;; esac
  echo 'sdlc: init.sh must be sourced; fix: . scripts/init.sh' >&2; exit 1
fi
if [ ! -f scripts/init.mjs ]; then echo "sdlc: scripts/init.mjs is not in ${PWD:-}; fix: cd to the repository root, then . scripts/init.sh" >&2; unset __sdlc_src; return 1; fi
__sdlc_show=0
for __sdlc_arg in "$@"; do case "$__sdlc_arg" in -h|--help|--print-id) __sdlc_show=1 ;; esac; done
__sdlc_out=$(node scripts/init.mjs "$@") || {
  __sdlc_rc=$?; eval "unset __sdlc_src __sdlc_show __sdlc_arg __sdlc_out __sdlc_rc; return $__sdlc_rc"
}
if [ "$__sdlc_show" = 1 ]; then printf '%s\n' "$__sdlc_out"; else eval "$__sdlc_out"; fi
hash -r 2>/dev/null
unset __sdlc_src __sdlc_show __sdlc_arg __sdlc_out __sdlc_rc
return 0 2>/dev/null
