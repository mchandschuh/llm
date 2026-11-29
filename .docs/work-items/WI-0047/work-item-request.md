---
title: "llm agent: bounded tool loop over a workspace"
priority: medium
---

Vision concept "Agent": a request with tools running a bounded loop over a sandboxed workspace.

  llm agent <prompt> [--workspace <dir>] [--tools read,write,list,edit,run] [--allow-command <exe>]...
                     [--system <file>] [--max-rounds <n>] [--format=full|raw]
- `--workspace` defaults to the current directory. `--tools` defaults to read,list (read-only). `run` requires at
  least one `--allow-command`.
- The loop stops at the model's final answer or at `--max-rounds` (default 20). Reaching the limit is reported
  distinctly in `--format=full` (stop reason, rounds, tool-call count) and exits non-zero.
- The agent run is an ordinary call with a runId. If WI-0033 has merged, it is recorded through the run store like
  any other call; this item does not depend on it. Recording each round as a child run is WI-0049.
- `llm agent -h` documents the options; `llm -h` lists the command. Tests use the fake claude CLI driving
  scripted tool calls. No session persistence in this item.

Depends on: WI-0045 (file tools); WI-0046 (run tool).
Unblocks: WI-0048, WI-0049, WI-0050.

Common non-goals and constraints (all items in the vision series):
- `npm test` never starts the real `claude` CLI or calls a provider; tests use tests/fixtures/fake-claude.mjs and the guard in tests/support/claude-guard.ts. Live checks stay behind `npm run test:live:*`.
- No new providers. No optimizer and no consumer domain logic (sdlc, finance, personal) in llm.
- Every new persisted or emitted shape gets a versioned JSON Schema under schemas/; a changed shape is a new schema version.
- Storage is local by default; nothing is sent anywhere except to the chosen provider. Run records store digests, not content, unless a data policy says otherwise. No daemon: one process per call.
- README.md, SKILL.md and requests/README.md describe behavior as implemented; update them in the same item when user-visible behavior changes.
- Source: .docs/vision.md. Dependencies below are code dependencies; copy them into `dependsOn` exactly. Shared files (src/types.ts, src/index.ts, README.md, src/cli/help.ts) are merge concerns, not dependencies.
