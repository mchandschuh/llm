---
title: "install_agent_skill.mjs tests: no case for a symlinked <skills>/llm directory"
priority: nit
authoredBy: sdlc-reviewer WI-0056
fromRepository: llm
---


## Observed need

Found in repository llm, work item WI-0056 (installer refusal before `npm link`), review round 1, on branch
`WI-0056-install-link-refusal` at `92cde20`, with npm 11.19.0.

`assertNoForeignPath` in `scripts/install_agent_skill.mjs` refuses when `<skills>/llm` exists and is not a
directory. No test in `tests/install-agent-skill.test.ts` depends on that branch:

- With the branch removed, all 7 tests of the file still pass.
- The only planned input is a regular file at `<skills>/llm`. Without the branch that run still exits 1 before
  npm, with a raw `ENOTDIR: not a directory, lstat '<skills>/llm/SKILL.md'`. The test's check that stderr
  contains the foreign path matches the nested path.
- With the branch removed and `<skills>/llm` a symbolic link to an empty directory, `npm link` ran and created
  the package link and the `llm` command before `ensureDirectory` refused. With the branch present the same input
  is refused before npm and the prefix stays empty.

The code is correct today. A later edit that drops the branch would pass the tests and change the prefix in a
refused run.

## Required behavior

- A test runs the installer with `<skills>/llm` as a symbolic link to a directory and requires a refusal that
  names `<skills>/llm`, runs no `npm link` and leaves the prefix unchanged. The test fails when the
  `<skills>/llm` branch of the check is removed.

## Scope limits

- Test only. No change to the installer's behavior, the two skill links or the installer's argument.
- No provider calls; tests never touch the user's HOME, skills directories or npm prefix.

The repository llm has no guidelines file, so no scope clause applies.
