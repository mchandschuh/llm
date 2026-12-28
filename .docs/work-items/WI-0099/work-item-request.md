---
title: "llm runs cache-reuse: report the sum of cacheWriteTokens, so that a claude group gives a share of the prompt"
priority: low
authoredBy: sdlc-implementer WI-0084
fromRepository: llm
---


## Observed need

Found in repository llm while implementing WI-0084 (branch `WI-0084-provider-input-token-meaning`).

`llm runs cache-reuse` reports, per request and variant, `inputTokens`, `cacheReadTokens` and their quotient. For the
`claude` provider `inputTokens` leaves out the cache reads and the cache writes (Anthropic's API documentation,
https://platform.claude.com/docs/en/build-with-claude/prompt-caching, read 2026-12-26; that the Claude Code CLI's result
counts the same way is inferred). The share of the prompt read from the cache is therefore
`cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens)`. A `claude` run record holds `cacheWriteTokens`
when the CLI reports it (`src/claude-provider.ts`), but the report does not (`src/cache-reuse.ts`), so a reader has to
add it up from the run records, applying the same rule for which runs are measured. WI-0075 made a change of the prompt
layout depend on this measurement showing a material saving.

## Required behavior

- Each group of the report also gives the cache write tokens of its measured runs.
- A measured run without `cacheWriteTokens` is not counted as 0: the request's plan says how a group with such a run is
  shown (for example as an unknown sum).
- The documentation of the report says how the share of the prompt follows from the counts.

## Scope limits

- No change to the run record, to what a run records, to the prompt layout or to the variant digest.
- cache-reuse/v1 is a closed schema, so a new member needs the version change or compatibility decision the repository's
  schema rules ask for.
- The `openrouter` adapter records no cache write count (`src/provider.ts`), and its `inputTokens` already gives the
  share, so this asks for no adapter change.
- llm keeps the counts unconverted and estimates no saving.

## Guidelines

SCOPE-4 (measuring runs: run records with usage and cost) and SCOPE-3 (monitoring runs).
