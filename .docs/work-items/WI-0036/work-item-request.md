---
title: "Quality signals: llm feedback and recorded deterministic signals"
priority: high
---

Vision concept "Quality signal": quality is often known only after the run, by someone else. A consumer needs only
the run ID llm returned.

- schemas/signal/v1: `{ runId, metric, value (number), source: deterministic|evaluator|consumer|person, sourceId?,
  recordedAt, note? }`. Metric names are free-form dotted identifiers; llm defines none beyond its own
  deterministic ones (documented).
- Signals are appended to the run store as their own records (the RunStore interface gains append/read for
  signals); run records are never edited.
- `llm feedback <run-id> --metric <name> --value <number> [--source consumer|person] [--note <text>]` and a
  library `recordSignal(...)`. An unknown run ID is refused (non-zero, JSON error envelope) and nothing is written.
- llm records free deterministic signals for every run: `llm.schema_valid` (0/1) when an output schema applies, and
  `llm.parameters_valid` for request runs.
- `llm runs show <id>` is not changed here (WI-0037 does that).

Depends on: WI-0033 (signals are stored in and point to its records).
Unblocks: WI-0037, WI-0040, WI-0044, and transitively WI-0041, WI-0053.

Common non-goals and constraints (all items in the vision series):
- `npm test` never starts the real `claude` CLI or calls a provider; tests use tests/fixtures/fake-claude.mjs and the guard in tests/support/claude-guard.ts. Live checks stay behind `npm run test:live:*`.
- No new providers. No optimizer and no consumer domain logic (sdlc, finance, personal) in llm.
- Every new persisted or emitted shape gets a versioned JSON Schema under schemas/; a changed shape is a new schema version.
- Storage is local by default; nothing is sent anywhere except to the chosen provider. Run records store digests, not content, unless a data policy says otherwise. No daemon: one process per call.
- README.md, SKILL.md and requests/README.md describe behavior as implemented; update them in the same item when user-visible behavior changes.
- Source: .docs/vision.md. Dependencies below are code dependencies; copy them into `dependsOn` exactly. Shared files (src/types.ts, src/index.ts, README.md, src/cli/help.ts) are merge concerns, not dependencies.
