---
title: Test that llm agent writes its run record and child links to a store adapter
priority: low
authoredBy: sdlc-reviewer WI-0073, revised by sdlc-claude-entry
fromRepository: llm
---


Replaces draft `WI-0073-reviewer-agent-record-adapter-test`.

## Observed need

Read on master at f9e589a (v0.7.0). The test `WI-0073-10000000_TC-CLI-COMMANDS-USE-ADAPTER` in
`tests/store-adapters.test.ts` asserts for `llm agent -c` that the adapter's operation count rises, that the chat-session
store holds one agent session and that no unresolved-store message is printed. It does not assert which run records the
adapter received; the file names neither `aggregatesChildRuns` nor `parentRunId`.

`recordingTarget` and `namedRunStore` in `src/agent.ts` catch a resolution failure and return undefined, and each round's
`complete` call then resolves the configured store itself. So a change that made `src/agent.ts` resolve from
`RunStoreFactory` alone would lose the agent run record and the `parentRunId` of the round records for an adapter store,
and the test would still pass.

The review of WI-0073 ran that change at f7564c8 in a temporary copy, against `tests/store-adapters.test.ts` only, and
printed `[toolRounds, child or top, aggregatesChildRuns]` for each record the adapter received after the eight commands
(not run again):

- unmutated: `[[0,"top",false],[0,"child",false],[0,"top",true],[0,"top",false]]`
- factory-only: `[[0,"top",false],[0,"top",false],[0,"top",false]]`, and the test passed

The code is correct. `tests/run-agent.test.ts` asserts the links for `runAgent` with a run store given by the caller,
which does not resolve a configured adapter.

## Required behavior

- A test fails when `llm agent -c`, with a store adapter as the configured run store, does not leave in that store a
  record with `aggregatesChildRuns: true` and at least one record whose `parentRunId` is the `runId` of that record.

## Scope limits

- A test only. No change to source, schemas or documentation.

## Guidelines

SCOPE-9 (the pluggable stores that hold run records) and CONSTRAINT-6 ("every run has an identifier and links to the
identifiers beneath it"). The test protects behavior that WI-0073_REQ_001 already requires.
