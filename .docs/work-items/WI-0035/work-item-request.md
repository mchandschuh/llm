---
title: "llm runs summary: count, failure rate, tokens, cost, latency by group"
priority: medium
---

Vision "Monitor": summaries by request, variant, model, and tag over a time range.

- `llm runs summary --by request|variant|model|provider|tag:<key> [same filters as llm runs]` prints, per group:
  run count, failure count and rate, input/output/cache tokens (sum and mean), cost sum (only over runs whose cost
  source is `reported`, with the count of runs of unknown cost shown separately), and latency p50/p90/p99.
- `--format=table|json`; the JSON shape has its own schema (schemas/run-summary/v1).
- Percentiles and rates are computed by tested library functions; empty groups and zero runs are handled.

Depends on: WI-0034 (reuses its filter function and options).
Unblocks: WI-0037 (adds quality columns), WI-0053.

Common non-goals and constraints (all items in the vision series):
- `npm test` never starts the real `claude` CLI or calls a provider; tests use tests/fixtures/fake-claude.mjs and the guard in tests/support/claude-guard.ts. Live checks stay behind `npm run test:live:*`.
- No new providers. No optimizer and no consumer domain logic (sdlc, finance, personal) in llm.
- Every new persisted or emitted shape gets a versioned JSON Schema under schemas/; a changed shape is a new schema version.
- Storage is local by default; nothing is sent anywhere except to the chosen provider. Run records store digests, not content, unless a data policy says otherwise. No daemon: one process per call.
- README.md, SKILL.md and requests/README.md describe behavior as implemented; update them in the same item when user-visible behavior changes.
- Source: .docs/vision.md. Dependencies below are code dependencies; copy them into `dependsOn` exactly. Shared files (src/types.ts, src/index.ts, README.md, src/cli/help.ts) are merge concerns, not dependencies.
