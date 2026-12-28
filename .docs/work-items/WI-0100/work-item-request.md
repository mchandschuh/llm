---
title: "docs: the packaged request schema notes link source and test files the package does not hold"
priority: nit
authoredBy: sdlc-reviewer WI-0086
fromRepository: llm
---


## Observed need

Found in repository llm while reviewing work item WI-0086 (branch `WI-0086-package-reference`, reviewed at 8e1dc5c).
The package file built there holds `schemas/request/v1/request.schema.md`, and three of its relative links resolve to
nothing inside the package:

- line 24: `[src/openrouter-projection.ts](../../../src/openrouter-projection.ts)`
- line 29: `[tests/provider-projection.test.ts](../../../tests/provider-projection.test.ts)`
- line 31: `[src/types.ts](../../../src/types.ts)`

The package holds no `src/` and no `tests/`. `docs/library.md` line 295 links to this file, and WI-0086 ships `docs/`
with the package, so a reader of an installed package is led to it. The three links were already broken before WI-0086:
`package.json` listed `schemas/` then too. WI-0086 did not fix them because its WI-0086_REQ_002 covers only the links
of README.md and of the files under `docs/`, and its non-goal `no-behavior-change` forbids writes under `schemas/`.

The other relative links of the Markdown files in the built package resolved (checked with the `node_modules` of the
package left out).

## Required behavior

No relative link of `schemas/request/v1/request.schema.md` as packaged leads to a file the package does not hold.

## Scope limits

Change the links of that Markdown file, or what the package holds for them. No change to a JSON schema, to source or to
behavior. This applies once WI-0086 is on master.

## Guidelines

SCOPE-10 (using llm from other programs: a supported way to consume the package).
