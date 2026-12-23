---
title: "Library API: stable exports refer to types the root does not export"
priority: low
authoredBy: sdlc-reviewer WI-0051
fromRepository: llm
---


## Observed need

Repository llm, work item WI-0051 (branch `WI-0051-curate-public-library-api`, commit eb9c381).
README "Library API" says the internal tier "covers symbols that the root does not export" and carries no
compatibility promise. The signatures of stable exports refer to six types that the root does not export:

- `TaskValue`, `JsonObject` and `InlineJsonSchema` (for example through `LlmRequest`);
- `ProviderCompletionRequestBase` (through `ProviderCompletionRequest` and `LlmProvider`);
- `ResponseStatus` and `SchemaMetadata` (through `LlmResponse`).

A consumer cannot import them by name, and the README does not say whether their shape is covered by the stable
promise of the types that use them. `LlmResponse.status` is a `ResponseStatus`, for example. The names were not
exported before WI-0051 either. Found by walking the type references of `dist/index.d.ts` with the TypeScript
compiler; no stable export refers to an experimental export.

## Required behavior

Ask the user which applies, then carry it out: export these types from the root (and assign each a tier), or state
in README "Library API" that the stable promise covers the shape of every type a stable export refers to.

## Scope limits

- No change to the behavior or signatures of any export.
- The nine internal symbols WI-0051 removed from the root stay off it.
