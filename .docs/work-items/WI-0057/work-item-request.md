---
title: Variant digest does not cover all content a run sends to the provider
priority: high
authoredBy: sdlc-reviewer WI-0032
fromRepository: llm
---


## Observed need

Found in repository llm, work item WI-0032 (variant digest and `llm req --dry-run`), during review of branch
`WI-0032-variant-digest-dry-run` at commit d9637ee. WI-0032 asks for "a stable identity for one concrete
configuration of a request, so two runs with the same digest were asked the same question in the same way", and
lists the inputs to hash. Two things a run sends to the provider are not covered by the digest:

1. `<name>.taskSchema.json`. `composeRequestPrompt` puts the task schema into the prompt, and it is not one of the
   eight hashed members. Two requests that differ only in it share a digest. This follows the WI-0032 member list;
   README.md, SKILL.md and the implementation record state the gap.
2. A `<name>.prompt.md` or `<name>.prompt.system.md` whose whole content is the relative path of a file in the
   request directory. A run sends the file's content (`normalizeRequest` calls `resolveSource`); the variant holds
   the path text. Observed for prompt.md with a prompt of `notes.txt` (no trailing newline): the run's task was
   `"one\n"`, the variant's `promptTemplate` was `"notes.txt"`, and changing `notes.txt` from `one` to `two` left
   the digest unchanged. The prompt.system.md case follows from reading `src/normalize.ts`; it was not run. No
   bundle in `requests/` does this.

WI-0033 will store this digest in run records and WI-0038 builds named variants on it. Changing what is hashed
after digests are stored changes them for unchanged requests, so deciding it before WI-0033 records digests is
cheaper.

## Required behavior

- Decide whether the task schema is part of a variant. If it is, include it in the hashed members and in the
  `--dry-run` document, as a new version of the variant schema if variant/v1 has been released by then.
- Make the variant cover the prompt and system prompt text a run actually sends before parameter substitution, or
  stop request bundles from treating prompt text as a file reference, and document the choice.
- README.md, SKILL.md and requests/README.md describe the result.

## Scope limits

- Parameter values and input files stay outside the variant.
- No run records, named variants or selection policies (WI-0033, WI-0038).
- requests/README.md changes need the operator confirmation requests/decisions.md D12 requires.
