---
title: Establish and document what each provider's inputTokens includes, so that llm runs cache-reuse can be read
priority: low
authoredBy: sdlc-reviewer WI-0075, revised by sdlc-claude-entry
fromRepository: llm
---


Replaces draft `WI-0075-reviewer-input-token-meaning`.

## Observed need

Found while reviewing WI-0075; the code and documents were read again on master at f9e589a (v0.7.0).

`llm runs cache-reuse` divides `usage.cacheReadTokens` by `usage.inputTokens`. Whether `inputTokens` includes the cache
reads has not been established for either built-in provider:

- the `claude` provider records `input_tokens`, `cache_read_input_tokens` and `cache_creation_input_tokens`
  (`src/claude-provider.ts`);
- the `openrouter` provider records `prompt_tokens` and `prompt_tokens_details.cached_tokens` (`src/provider.ts`).

Three places leave the question open and make one statement for every provider alike:

- `docs/quality-signals.md`, "Reporting cache reuse": whether input tokens include cache reads "is the provider's, so the
  quotient is not a share of the prompt and can be above `1`";
- `llm runs -h` (`src/cli/help.ts`): "the quotient can be above 1";
- the description of the quotient in `schemas/cache-reuse/v1/cache-reuse.schema.json`: "It can be above 1, because
  whether a provider's input tokens include its cache reads is the provider's."

From memory of the reviewer, and not checked: Anthropic's API reports `input_tokens` without the cache reads and cache
writes, while the OpenAI-compatible `prompt_tokens` includes `cached_tokens`. If that is so, the quotient of a `claude`
group can be far above 1 and is not a share of the prompt, while that of an `openrouter` group is at most 1 and is a
share of the input. The WI-0075 request makes a change of the prompt layout depend on the measurement showing a material
saving, so a reader has to know which of these a number is.

## Required behavior

- Check the documentation of each built-in provider for what its input token count includes, and cite it. For `claude`,
  check what the Claude Code CLI reports, which is where the counts come from.
- Document per provider in `docs/quality-signals.md` how to read `cacheReadPerInputToken`.
- Correct the statements of the three places above that hold for only one of the providers.
- If a share of the prompt cannot be derived from the two counts of the report for a provider, say which further recorded
  count it needs (for example `cacheWriteTokens`), and propose it rather than add it.

## Scope limits

- No change to the run record, to what a run records, to the prompt layout or to the variant digest.
- In the cache-reuse/v1 schema only description text changes.
- No provider-specific cache control API.
- WI-0075 keeps the counts unconverted; a conversion or an estimated saving would need the requester's agreement.

## Guidelines

SCOPE-4 (measuring runs: run records with usage and cost) and SCOPE-3 (monitoring runs).
