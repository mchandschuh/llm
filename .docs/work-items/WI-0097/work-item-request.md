---
title: "BUG: npm run test:pattern runs the whole suite instead of the tests that match the pattern"
priority: nit
authoredBy: sdlc-reviewer WI-0078
fromRepository: llm
---


## Observed need

Found in the review of WI-0078 on branch `WI-0078-skill-installer-package-path` (tip `b2f81c9`), Node 24.21.0. The branch changes neither `package.json` nor `docs/development.md`.

`package.json` defines `test:pattern` as `tsx --import ... --test tests/*.test.ts --test-name-pattern`. npm appends the caller's pattern at the end, so `--test-name-pattern` stands after the test files, where the Node test runner does not read it.

Run in the WI-0078 worktree: `npm run test:pattern -- 'WI-0078-10000000_TC-SCOPED-FOREIGN-PACKAGE'` exited 0 and reported `tests 639`, `pass 639`, although one test matches the pattern (`.claude/.scratch/WI-0078/reviewer-test-pattern.txt` in that worktree, for as long as the worktree exists).

`docs/development.md` documents two forms for running only matching tests: `npm run test:pattern -- 'provider validation fails'` and, as its "equivalent native" form, `npm test -- --test-name-pattern='provider validation fails'`. The second also puts the option after `tests/*.test.ts`. It was checked on one file: `tsx --test tests/install-agent-skill-package-name.test.ts --test-name-pattern=WI-0078-10000000_TC-SCOPED-FOREIGN-PACKAGE` ran both tests of the file.

## Required behavior

- The command that `docs/development.md` documents for running only the tests whose names match a pattern runs those tests and no other test.
- `docs/development.md` documents no form that runs the whole suite while it claims to filter.
- The `--import` guards of the `test` script stay in force for a filtered run.

## Scope limits

- `npm test` and the gate commands keep running the whole suite.
- No change to any test or to the CLI.

## Guidelines

No scope clause (SCOPE-1 to SCOPE-11) covers the repository's own developer scripts. The request should still be accepted because it is a defect in a documented command of this repository: a developer who follows `docs/development.md` believes a filtered run happened when the whole suite ran.
