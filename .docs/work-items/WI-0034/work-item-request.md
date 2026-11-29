---
title: "llm runs: list, filter, and show run records"
priority: high
---

Vision "Monitor": `llm runs` to list and filter runs.

- `llm runs [--request <name>] [--variant <digest-or-name>] [--model <m>] [--provider <p>] [--status <s>]
  [--tag key=value]... [--since <time>] [--until <time>] [--limit <n>] [--format=table|jsonl]` lists runs from the
  configured run store, newest first. Time accepts ISO timestamps and relative durations (e.g. `24h`, `7d`).
- `llm runs show <run-id>` prints one record as JSON; an unknown ID exits non-zero with the JSON error envelope.
- The filter logic is a reusable library function (later summaries and exports use the same filters).
- `llm runs -h` documents the options; `llm -h` lists the command. Read-only: never writes to the store.

Depends on: WI-0033 (reads its records through the RunStore interface).
Unblocks: WI-0035 (summaries reuse the filters), WI-0043 (prune subcommand), WI-0044 (export reuses the filters),
WI-0049 (child-run listing), and transitively WI-0037, WI-0053.

Common non-goals and constraints (all items in the vision series):
- `npm test` never starts the real `claude` CLI or calls a provider; tests use tests/fixtures/fake-claude.mjs and the guard in tests/support/claude-guard.ts. Live checks stay behind `npm run test:live:*`.
- No new providers. No optimizer and no consumer domain logic (sdlc, finance, personal) in llm.
- Every new persisted or emitted shape gets a versioned JSON Schema under schemas/; a changed shape is a new schema version.
- Storage is local by default; nothing is sent anywhere except to the chosen provider. Run records store digests, not content, unless a data policy says otherwise. No daemon: one process per call.
- README.md, SKILL.md and requests/README.md describe behavior as implemented; update them in the same item when user-visible behavior changes.
- Source: .docs/vision.md. Dependencies below are code dependencies; copy them into `dependsOn` exactly. Shared files (src/types.ts, src/index.ts, README.md, src/cli/help.ts) are merge concerns, not dependencies.
