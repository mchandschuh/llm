---
title: "Workspace-sandboxed file tools: read, write, list, edit"
priority: high
---

Vision gap: file tools exist only inline in tests/live/claude-live.mjs. The agent harness needs them as library code.

Extract and extend them into an exported library module that provides tool definitions plus a ToolInvoker bound
to one workspace root: `read_file`, `write_file`, `list_directory`, and `edit_file` (`path`, `oldText`,
`newText`; replaces exactly one occurrence; zero or several matches is a tool error that changes nothing).

- Every path resolves relative to the workspace root; a path that escapes it (`..`, absolute paths outside the
  root, symlinks resolving outside) is a tool error, never performed.
- read_file caps returned bytes and reports truncation.
- Exported from src/index.ts. Library only: no CLI command. tests/live/claude-live.mjs uses the new module.

Depends on: none.
Unblocks: WI-0046 run_command, WI-0047 llm agent, and transitively WI-0048, WI-0049, WI-0050.

Common non-goals and constraints (all items in the vision series):
- `npm test` never starts the real `claude` CLI or calls a provider; tests use tests/fixtures/fake-claude.mjs and the guard in tests/support/claude-guard.ts. Live checks stay behind `npm run test:live:*`.
- No new providers. No optimizer and no consumer domain logic (sdlc, finance, personal) in llm.
- Every new persisted or emitted shape gets a versioned JSON Schema under schemas/; a changed shape is a new schema version.
- Storage is local by default; nothing is sent anywhere except to the chosen provider. Run records store digests, not content, unless a data policy says otherwise. No daemon: one process per call.
- README.md, SKILL.md and requests/README.md describe behavior as implemented; update them in the same item when user-visible behavior changes.
- Source: .docs/vision.md. Dependencies below are code dependencies; copy them into `dependsOn` exactly. Shared files (src/types.ts, src/index.ts, README.md, src/cli/help.ts) are merge concerns, not dependencies.
