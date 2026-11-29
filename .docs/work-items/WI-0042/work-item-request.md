---
title: Budgets that refuse a run before the provider is called
priority: low
---

Vision "Limit": budgets per request and per period, which refuse a run before the provider is called.

- Layered config declares budgets: global and per request name, over a period (`1h`, `1d`, `30d`), limiting run
  count, total tokens, and reported cost. Spend is computed from the run store.
- A run that would start over budget is refused with a new response status `budget_exceeded` (new response schema
  version) and is itself recorded with that status; no provider call happens. The error names the budget, the
  period, the limit, and current spend.
- Runs of unknown cost count toward run and token limits only; this is stated in the docs.
- Per-call cost caps are out of scope unless the planner finds a provider mechanism; record that finding.

Depends on: WI-0033 (spend is read from the store; the refusal is recorded).
Unblocks: none.

Common non-goals and constraints (all items in the vision series):
- `npm test` never starts the real `claude` CLI or calls a provider; tests use tests/fixtures/fake-claude.mjs and the guard in tests/support/claude-guard.ts. Live checks stay behind `npm run test:live:*`.
- No new providers. No optimizer and no consumer domain logic (sdlc, finance, personal) in llm.
- Every new persisted or emitted shape gets a versioned JSON Schema under schemas/; a changed shape is a new schema version.
- Storage is local by default; nothing is sent anywhere except to the chosen provider. Run records store digests, not content, unless a data policy says otherwise. No daemon: one process per call.
- README.md, SKILL.md and requests/README.md describe behavior as implemented; update them in the same item when user-visible behavior changes.
- Source: .docs/vision.md. Dependencies below are code dependencies; copy them into `dependsOn` exactly. Shared files (src/types.ts, src/index.ts, README.md, src/cli/help.ts) are merge concerns, not dependencies.
