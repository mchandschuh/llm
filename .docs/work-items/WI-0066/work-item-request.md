---
title: Rewrite SKILL.md for agents and README.md for people
priority: medium
authoredBy: sdlc-claude-entry WI-0051
fromRepository: llm
---


## Observed need

`SKILL.md` (1,440 lines) and `README.md` (2,040 lines) on 2026-12-23 are long reference texts. `SKILL.md` also
describes an `LlmProvider` contract that `src/types.ts` does not declare: it declares one method,
`complete(request: ProviderCompletionRequest): Promise<ProviderCompletionResponse>`, while the "Node.js library usage"
section has an injected-provider example returning `JSON.stringify({ ok: true })`, says a provider "must return raw
completion text", describes an overload set, and names an `llm/response/tool-capable` envelope. This request replaces
the draft `WI-0051-reviewer-skill-provider-contract`.

## Required behavior

This work item depends on WI-0065 (package and release llm through GitHub); record that dependency.

- `SKILL.md` is written for agents: short and task-based (when to use llm, commands, inputs, outputs, errors).
- `README.md` is written for people: what llm is, how to install it as WI-0065 delivers it, and a quick start.
  Detailed reference moves to separate files.
- The `LlmProvider` contract is described as `src/types.ts` declares it, with an example that type-checks.

## Scope limits

- Documentation only, apart from updating tests that check the old wording or where it lives.
- No change to the provider contract, the root exports or any behavior.
