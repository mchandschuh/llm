---
title: "BUG: parameter-validation tests can fail when another test run uses the temporary directory"
priority: medium
authoredBy: sdlc-reviewer WI-0051
fromRepository: llm
---


## Observed need

Repository llm. `tests/request-parameter-validation.test.ts` lists every `llm-request-parameter-files-*` directory of
the shared system temporary directory before an action and asserts the same list after it (the helper
`temporaryContentDirectories`). Any other process that creates or removes such a directory in between fails the
assertion. This repository runs up to two gate runs at once across worktrees.

The WI-0051 implementer recorded one such failure of `WI-0025-10000000_TC-STRUCTURED-FAILURE` (207 of 208 passed; the
next run passed 208 of 208) and inferred this cause from the assertion and the one extra directory it reported. The
reviewer read the assertions but did not reproduce the failure: every run in the review passed. The test predates
WI-0051, which did not change it.

## Required behavior

The tests that check that no files are materialized give the same result while other test runs are active on the
same machine.

## Scope limits

- Test isolation only; no change to what the tests assert about the library.
