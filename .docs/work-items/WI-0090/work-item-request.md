---
title: "docs: name runAgent where the run-record reference names only llm agent"
priority: low
authoredBy: sdlc-reviewer WI-0071, revised by sdlc-claude-entry
fromRepository: llm
---


Replaces draft `llm-WI-0071-reviewer-agent-record-docs`.

## Observed need

WI-0071 exports `runAgent`, which appends the same run records as `llm agent` (review finding
WI-0071-30000000_FIND-006). The reference still describes those records as records of `llm agent` only. The line numbers
are those of master at f9e589a (v0.7.0).

One sentence is inaccurate:

- `docs/run-records.md` lines 44-48: llm fills "`parentRunId` only for the evaluator runs of `llm eval` (...) and for the
  records of an `llm agent` run (...), and no other record carries either." The round records of a `runAgent` run also
  carry `parentRunId` (asserted in `tests/run-agent.test.ts`).

Other places name only `llm agent` and are incomplete, not false:

- `docs/run-records.md` line 23 (run-record/v4), line 26 (run-record/v5), line 36 (`aggregatesChildRuns`) and line 292
  (`--parent`).
- `docs/budgets.md` line 54 (the record with `aggregatesChildRuns`).
- `docs/quality-signals.md` lines 147, 164 and 322 (the same record in the summary and in the cache-reuse report).
- `docs/requests-and-responses.md` line 153 (`tool_rounds_exhausted`).
- `docs/library.md`, the list after "The public exports also include" (line 34), which does not name `runAgent`.
- The `description` of `schemas/run-record/v4/run-record.schema.json` and `schemas/run-record/v5/run-record.schema.json`:
  "one round or run of `llm agent`".

## Required behavior

- No statement of the documentation says or implies that only `llm agent` produces agent run records: the sentence about
  `parentRunId` names `runAgent` runs too.
- Where the places listed above describe an agent run's records, they apply to `llm agent` and `runAgent`.
- The list of `docs/library.md` names `runAgent`.

## Scope limits

- Documentation and schema description text only: no behavior, record shape, schema constraint, `$id`, schema version or
  export changes.
- Statements that hold for the command only stay as they are, for example that `llm agent` records no `operationId`.

## Guidelines

SCOPE-4 (measuring runs: run records) and SCOPE-10 (the library API).
