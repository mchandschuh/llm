---
title: "README: remove the duplicated agent-skill installer section"
priority: low
---

Phase 1 of .docs/vision.md: a small, self-contained item that proves the sdlc pipeline in llm end to end.

The "Agent skill installation" section of README.md describes the installer twice. The first copy shows fixed
`$HOME/.cline/skills/llm/...` link paths, although scripts/install_agent_skill.mjs takes the destination skills
directory as its argument; "The installer is safe to rerun ..." appears twice (README.md lines 28 and 40).

Rewrite the section once, matching what scripts/install_agent_skill.mjs actually does: the destination argument,
the two links `<agent-skills>/llm/SKILL.md` and `<agent-skills>/llm/schemas`, the npm steps it runs, and the
rerun/refusal behavior, each stated once. This item changes only README.md.

Depends on: none.
Unblocks: none (it can be launched first by hand to pilot the pipeline).

Common non-goals and constraints (all items in the vision series):
- `npm test` never starts the real `claude` CLI or calls a provider; tests use tests/fixtures/fake-claude.mjs and the guard in tests/support/claude-guard.ts. Live checks stay behind `npm run test:live:*`.
- No new providers. No optimizer and no consumer domain logic (sdlc, finance, personal) in llm.
- Every new persisted or emitted shape gets a versioned JSON Schema under schemas/; a changed shape is a new schema version.
- Storage is local by default; nothing is sent anywhere except to the chosen provider. Run records store digests, not content, unless a data policy says otherwise. No daemon: one process per call.
- README.md, SKILL.md and requests/README.md describe behavior as implemented; update them in the same item when user-visible behavior changes.
- Source: .docs/vision.md. Dependencies below are code dependencies; copy them into `dependsOn` exactly. Shared files (src/types.ts, src/index.ts, README.md, src/cli/help.ts) are merge concerns, not dependencies.
