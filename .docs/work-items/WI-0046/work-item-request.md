---
title: run_command tool with allowlist, timeout, and output caps
priority: medium
---

Vision principle "Least authority": commands are allowlisted and sandboxed to a workspace.

Add a `run_command` tool to the workspace tool module. Arguments: `argv` (array; executed without a shell),
optional `timeoutMs`. The cwd is the workspace root.
- Only executables in a caller-supplied allowlist run; anything else is a tool error and nothing is spawned. The
  default allowlist is empty.
- Enforces a timeout (process killed, `timedOut: true`) and caps stdout/stderr bytes (`truncated: true`).
- Result: `{ exitCode, stdout, stderr, timedOut, truncated }`. A non-zero exit is a result, not a tool error.
Library only.

Depends on: WI-0045 (added to that module; uses its workspace root).
Unblocks: WI-0047, and transitively WI-0048, WI-0049, WI-0050.

Common non-goals and constraints (all items in the vision series):
- `npm test` never starts the real `claude` CLI or calls a provider; tests use tests/fixtures/fake-claude.mjs and the guard in tests/support/claude-guard.ts. Live checks stay behind `npm run test:live:*`.
- No new providers. No optimizer and no consumer domain logic (sdlc, finance, personal) in llm.
- Every new persisted or emitted shape gets a versioned JSON Schema under schemas/; a changed shape is a new schema version.
- Storage is local by default; nothing is sent anywhere except to the chosen provider. Run records store digests, not content, unless a data policy says otherwise. No daemon: one process per call.
- README.md, SKILL.md and requests/README.md describe behavior as implemented; update them in the same item when user-visible behavior changes.
- Source: .docs/vision.md. Dependencies below are code dependencies; copy them into `dependsOn` exactly. Shared files (src/types.ts, src/index.ts, README.md, src/cli/help.ts) are merge concerns, not dependencies.
