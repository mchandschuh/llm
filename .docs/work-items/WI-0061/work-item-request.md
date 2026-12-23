---
title: "Library API: export the types that stable exports refer to"
priority: low
authoredBy: sdlc-reviewer WI-0051
fromRepository: llm
---


## Observed need

README "Library API" says the internal tier "covers symbols that the root does not export" and carries no
compatibility promise, but the signatures of stable exports refer to types that the root does not export. Measured on
master 6419785 by the WI-0061 planner, there are twelve:

- `TaskValue`, `JsonObject`, `InlineJsonSchema`, `ProviderCompletionRequestBase`, `ResponseStatus`, `SchemaMetadata`;
- `CompleteRequestResult`, `RunFields`, `TokenUsage`, `RunCost`, `ReportedAmount`, `ProviderReport`.

The stable `CompletionOptions` also refers to the experimental `RunStore` and `CallObserver`, which the root already
exports.

## Owner decision, 2026-12-23

- Export all twelve types from the root, as stable.
- On `RunStore` and `CallObserver`, in the owner's words: "Are these types required for using other exported
  types/functions, if so, they should be exported, otherwise, follow the experimental guidance."

## Required behavior

- The root exports the twelve types, listed as stable in README "Library API". Any further unexported type that a
  stable export refers to when the work is planned is handled the same way.
- Every type needed to use an exported type or function is exported. `RunStore` and `CallObserver` are; check the
  types they in turn refer to.
- `RunStore` and `CallObserver` stay experimental. README "Library API" says that the stable promise does not cover
  the shape of an experimental type that a stable export refers to.

## Scope limits

- No change to the behavior or signatures of any export.
- The nine internal symbols WI-0051 removed from the root stay off it, unless one is needed to use an exported type or
  function; report that to the owner first.
