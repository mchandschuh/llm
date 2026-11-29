---
title: "Evaluation sets: llm eval with deterministic graders"
priority: low
---

Vision concept "Evaluation set": a request ships fixed cases; offline comparison and live monitoring use the same data.

- A request bundle may include cases (e.g. `<name>.eval/<case>.json`, schema in schemas/eval-case/v1): parameters
  plus a grader. Deterministic graders only in this item: exact JSON equality, JSON subset match, and a JSON Schema
  the output must satisfy.
- `llm eval <request> [--variant <v>]... [--case <id>]...` runs each case against each chosen variant (default: the
  default variant) as ordinary recorded runs tagged with an evaluation ID, and records a signal per grader
  (`eval.pass` 0/1, source `deterministic`).
- Prints a per-variant table (pass count, rate, tokens, cost, latency) and exits non-zero only on harness errors,
  not on failing cases. Tests use the fake claude CLI.

Depends on: WI-0036 (grades are signals); WI-0038 (cases run against named variants).
Unblocks: WI-0041.

Common non-goals and constraints (all items in the vision series):
- `npm test` never starts the real `claude` CLI or calls a provider; tests use tests/fixtures/fake-claude.mjs and the guard in tests/support/claude-guard.ts. Live checks stay behind `npm run test:live:*`.
- No new providers. No optimizer and no consumer domain logic (sdlc, finance, personal) in llm.
- Every new persisted or emitted shape gets a versioned JSON Schema under schemas/; a changed shape is a new schema version.
- Storage is local by default; nothing is sent anywhere except to the chosen provider. Run records store digests, not content, unless a data policy says otherwise. No daemon: one process per call.
- README.md, SKILL.md and requests/README.md describe behavior as implemented; update them in the same item when user-visible behavior changes.
- Source: .docs/vision.md. Dependencies below are code dependencies; copy them into `dependsOn` exactly. Shared files (src/types.ts, src/index.ts, README.md, src/cli/help.ts) are merge concerns, not dependencies.
