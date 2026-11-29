---
title: "response/v2: run ID, model, timing, token usage, and cost on every response"
priority: urgent
---

Vision gap: `LlmResponse` (src/types.ts) has status, output, attempt and tool counts, and errors, but no run
identity, usage, cost, model, or duration. The claude provider reads only `result` and `structured_output` from
the CLI's JSON envelope and drops the rest. Every later measurement item needs these facts.

Introduce response/v2 (schemas/response/v2) once, with all of these fields, so later items do not bump it again:
- `runId`: a unique ID generated per `complete`/`completeRequest` call (and per chat turn), returned on every
  response including failures.
- `provider` and `model` actually used; `startedAt` (ISO time) and `durationMs` of the whole call.
- `usage`: input, output, cache-read and cache-write tokens summed over every provider call of the run
  (attempts, correction retries, tool rounds), each optional when the provider does not report it.
- `cost`: `{ amount, currency, source }` where `source` is `reported` or `unknown`. Only provider-reported cost is
  recorded; there is no price table (a minimal choice the vision's open question may revisit).
- `ProviderCompletionResponse` gains an optional usage/cost/model report; the claude provider reads it from the
  CLI envelope (`usage`, `total_cost_usd`, model fields), openrouter from its `usage` block. The fake claude CLI
  emits these fields so tests cover them.
- The CLI's full output shows the new fields; `--format=raw` is unchanged. response/v1 stays valid for history.

Depends on: none.
Unblocks: WI-0033 (run store records these fields), WI-0052 (scripted provider reports usage), and transitively
the whole measurement, quality, and evolution series.

Common non-goals and constraints (all items in the vision series):
- `npm test` never starts the real `claude` CLI or calls a provider; tests use tests/fixtures/fake-claude.mjs and the guard in tests/support/claude-guard.ts. Live checks stay behind `npm run test:live:*`.
- No new providers. No optimizer and no consumer domain logic (sdlc, finance, personal) in llm.
- Every new persisted or emitted shape gets a versioned JSON Schema under schemas/; a changed shape is a new schema version.
- Storage is local by default; nothing is sent anywhere except to the chosen provider. Run records store digests, not content, unless a data policy says otherwise. No daemon: one process per call.
- README.md, SKILL.md and requests/README.md describe behavior as implemented; update them in the same item when user-visible behavior changes.
- Source: .docs/vision.md. Dependencies below are code dependencies; copy them into `dependsOn` exactly. Shared files (src/types.ts, src/index.ts, README.md, src/cli/help.ts) are merge concerns, not dependencies.
