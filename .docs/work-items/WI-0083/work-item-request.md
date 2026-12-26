---
title: "llm help: list llm runs summary, and name --parent and --operation in the llm runs usage line"
priority: low
authoredBy: sdlc-reviewer WI-0074, revised by sdlc-claude-entry
fromRepository: llm
---


Replaces draft `WI-0074-reviewer-runs-help-completeness`.

## Observed need

Checked with the built CLI and the source on master at f9e589a (v0.7.0) on 2026-12-25:

- Neither `llm --help` nor `llm runs -h` mentions `llm runs summary`, although both list `show`, `prune`, `export` and
  `cache-reuse`. So no help text names the command or its `--by` groupings (`request`, `variant`, `model`, `provider`,
  `operation`, `tag:<key>`). `llm runs summary -h` exits 2 with a usage error; the usage line appears only in such errors.
  WI-0035 left the help text for the summary out on purpose (a non-goal of that work item).
- The usage line of `llm runs` (`RUNS_USAGE` in `src/cli/arguments.ts`), printed by `llm --help`, `llm runs -h` and the
  usage errors of `llm runs`, names neither `--parent` (WI-0049) nor `--operation` (WI-0074), which the option list of
  `llm runs -h` does describe. So `llm runs --operation=` answers "--operation requires a value." after a usage line that
  does not list the option. `tests/data-policies.test.ts` pins the line, which is why both work items left it unchanged.

## Required behavior

- `llm --help` and `llm runs -h` name `llm runs summary` with its usage line, and `llm runs -h` describes the `--by`
  groupings.
- The usage line of `llm runs` names every option `llm runs` accepts.
- The tests that pin the previous usage lines are re-pinned to the new ones.
- A test fails when an option that `llm runs` accepts is missing from its usage line.

## Scope limits

- Help and usage text only: no option, command, exit status or other output changes. `llm runs summary -h` stays a usage
  error.
- `llm runs cache-reuse` does not accept `--operation`; its usage line stays as it is.

## Guidelines

SCOPE-3 (monitoring runs: listing, filtering and summaries).
