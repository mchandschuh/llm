---
title: Named agent definitions from configured directories
priority: low
---

Vision "Run": `llm agent --agent` for named agents, so consumers (e.g. sdlc) keep agent definitions in their own repository.

Let `llm agent --agent <name> <prompt>` load a definition, resolved like request directories:
`agentDirectories` (array of absolute paths) in the layered config.json.
- A definition is `<dir>/<name>/agent.md`: YAML front matter (`description`, `tools`, `allowCommands`,
  `maxRounds`, optional `provider`/`model`/`thinking`) followed by the system prompt. Its schema is published.
- Command-line options override definition values. A name found in more than one directory fails with a
  configuration_error naming every match. An invalid definition fails with a configuration_error.
- `llm agent -h` lists available agents with their descriptions. The run record's request name is the agent name.

Depends on: WI-0047 (definitions supply its options).
Unblocks: none.

Common non-goals and constraints (all items in the vision series):
- `npm test` never starts the real `claude` CLI or calls a provider; tests use tests/fixtures/fake-claude.mjs and the guard in tests/support/claude-guard.ts. Live checks stay behind `npm run test:live:*`.
- No new providers. No optimizer and no consumer domain logic (sdlc, finance, personal) in llm.
- Every new persisted or emitted shape gets a versioned JSON Schema under schemas/; a changed shape is a new schema version.
- Storage is local by default; nothing is sent anywhere except to the chosen provider. Run records store digests, not content, unless a data policy says otherwise. No daemon: one process per call.
- README.md, SKILL.md and requests/README.md describe behavior as implemented; update them in the same item when user-visible behavior changes.
- Source: .docs/vision.md. Dependencies below are code dependencies; copy them into `dependsOn` exactly. Shared files (src/types.ts, src/index.ts, README.md, src/cli/help.ts) are merge concerns, not dependencies.
