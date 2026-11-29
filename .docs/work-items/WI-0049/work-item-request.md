---
title: Record agent rounds as child runs of the agent run
priority: low
---

Vision: "Every round is part of the parent run record, so agent cost and quality are measured like any other
request." This replaces a separate agent trace format.

- Each provider round of `llm agent` appends a run record with `parentRunId` set to the agent run, carrying that
  round's usage, duration, stop reason, and the tool calls made (names, argument digests, ok/error, durations;
  never file contents).
- The agent's own record carries the summed usage and cost of its rounds.
- `llm runs show <agent-run-id>` lists child runs; `llm runs` gains `--parent <run-id>`.

Depends on: WI-0047 (the loop being recorded); WI-0033 (record schema with parentRunId and the store); WI-0034
(extends `llm runs` and `llm runs show`).
Unblocks: none.

Common non-goals and constraints (all items in the vision series):
- `npm test` never starts the real `claude` CLI or calls a provider; tests use tests/fixtures/fake-claude.mjs and the guard in tests/support/claude-guard.ts. Live checks stay behind `npm run test:live:*`.
- No new providers. No optimizer and no consumer domain logic (sdlc, finance, personal) in llm.
- Every new persisted or emitted shape gets a versioned JSON Schema under schemas/; a changed shape is a new schema version.
- Storage is local by default; nothing is sent anywhere except to the chosen provider. Run records store digests, not content, unless a data policy says otherwise. No daemon: one process per call.
- README.md, SKILL.md and requests/README.md describe behavior as implemented; update them in the same item when user-visible behavior changes.
- Source: .docs/vision.md. Dependencies below are code dependencies; copy them into `dependsOn` exactly. Shared files (src/types.ts, src/index.ts, README.md, src/cli/help.ts) are merge concerns, not dependencies.
