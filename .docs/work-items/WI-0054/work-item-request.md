---
title: Provide versioned request and response fixtures and a compatibility table for consumers
priority: medium
authoredBy: sdlc-claude-entry (owner's roadmap of 2026-12-17)
fromRepository: vector
---


Roadmap item L01 of Vector's intake roadmap. Needed there by V06, and by G01 in langgraph-exec.

## Observed need

Vector pins llm at `15f0aad`, with response v1. The current package exports request v1 and response v2. Vector's adapter accepts only a closed response shape, so a simple update could treat valid answers as malformed. langgraph-exec imports `REQUEST_SCHEMA_V2` and `RESPONSE_SCHEMA_V2`, which `src/index.ts` does not export (checked 2026-12-17).

## Required behavior

- Versioned fixtures for: structured success, invalid output, cancellation, answers with tool use, and missing usage or cost. Cover the v1 that Vector pins and the current v2.
- A table of which package versions produce and accept which schema versions.
- Consumers can use the fixtures through the public testing export, without a provider, credentials or a sibling checkout.
- Show an adapter test against both versions.

Extends WI-0052 (complete) and WI-0053 (active). If it fits WI-0053, say so instead of duplicating it.

Depends on: nothing open.

## Scope limits

No change to the request or response formats.
