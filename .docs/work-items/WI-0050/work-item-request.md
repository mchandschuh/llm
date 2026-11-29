---
title: Resumable agent sessions
priority: low
---

Vision phase 3: resumable sessions.

Let agent runs persist and continue through the existing chat-session store:
- `llm agent -c <prompt> [--print-chat-id]` starts a persisted agent session, the same handoff as `llm -c`;
  `llm agent --continue <prompt>` continues the session named by `LLM_CHAT_ID`.
- Persisted history includes assistant tool calls and their tool results, in order; workspace, tool selection, and
  allowlist are stored with the session and reused on continue.
- Continuing a non-agent chat session as an agent session (or the reverse) is rejected.

Depends on: WI-0047 (persists and continues its runs).
Unblocks: none.

Common non-goals and constraints (all items in the vision series):
- `npm test` never starts the real `claude` CLI or calls a provider; tests use tests/fixtures/fake-claude.mjs and the guard in tests/support/claude-guard.ts. Live checks stay behind `npm run test:live:*`.
- No new providers. No optimizer and no consumer domain logic (sdlc, finance, personal) in llm.
- Every new persisted or emitted shape gets a versioned JSON Schema under schemas/; a changed shape is a new schema version.
- Storage is local by default; nothing is sent anywhere except to the chosen provider. Run records store digests, not content, unless a data policy says otherwise. No daemon: one process per call.
- README.md, SKILL.md and requests/README.md describe behavior as implemented; update them in the same item when user-visible behavior changes.
- Source: .docs/vision.md. Dependencies below are code dependencies; copy them into `dependsOn` exactly. Shared files (src/types.ts, src/index.ts, README.md, src/cli/help.ts) are merge concerns, not dependencies.
