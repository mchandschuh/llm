---
title: Run-record schema and pluggable local run store; record every call
priority: urgent
---

Vision concept "Run record": every completion, request run, and agent run appends one durable, schema-validated
record to a pluggable run store. Measurement comes first: runs made before this exists are never seen.

- schemas/run-record/v1 defines the record. Include now the optional fields later items fill, so they do not bump
  the schema: identity (runId, request name and directory, variant `{ digest, name? }`, `parentRunId`, caller
  `tags` map, `evaluation` ID), inputs (`inputDigest` over parameters and files; no content), execution
  (provider, model, attempts and correction retries, tool rounds and calls, stop reason, startedAt, durationMs),
  usage and cost (as in response/v2, with the reported/unknown flag), outcome (status, schema validity, error codes).
- A RunStore interface (append, read by run ID, iterate a time range) resolved from layered config like the chat
  session store (src/chat-session-store.ts, src/chat-session-config.ts). Default: local append-only JSON lines
  under a configurable root (one file per day is acceptable). Records are never edited. Records are validated
  when read; an invalid line is reported, not silently skipped.
- `complete`, `completeRequest`, chat turns, and the CLI (`llm`, `llm -c`, `llm req`, `llm summarize`)
  append one record per call, including failed calls. A store write failure is reported in the response errors
  and does not lose the completion result.
- Callers attach tags: `CompletionOptions.tags` and repeatable `--tag key=value` on the CLI.
- Tests use a temporary store root; no test writes to the user's home.

Depends on: WI-0031 (response/v2 supplies runId, model, timing, usage, cost to record); WI-0032 (variant digest to record).
Unblocks: WI-0034 llm runs, WI-0036 signals, WI-0038 variants, WI-0042 budgets, WI-0043 data policy, WI-0049 agent
child runs, and transitively the rest of phase 4.

Common non-goals and constraints (all items in the vision series):
- `npm test` never starts the real `claude` CLI or calls a provider; tests use tests/fixtures/fake-claude.mjs and the guard in tests/support/claude-guard.ts. Live checks stay behind `npm run test:live:*`.
- No new providers. No optimizer and no consumer domain logic (sdlc, finance, personal) in llm.
- Every new persisted or emitted shape gets a versioned JSON Schema under schemas/; a changed shape is a new schema version.
- Storage is local by default; nothing is sent anywhere except to the chosen provider. Run records store digests, not content, unless a data policy says otherwise. No daemon: one process per call.
- README.md, SKILL.md and requests/README.md describe behavior as implemented; update them in the same item when user-visible behavior changes.
- Source: .docs/vision.md. Dependencies below are code dependencies; copy them into `dependsOn` exactly. Shared files (src/types.ts, src/index.ts, README.md, src/cli/help.ts) are merge concerns, not dependencies.
