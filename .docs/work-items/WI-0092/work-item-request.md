---
title: A variant that offers run without an allowlist is reported as a usage error, and only when drawn
priority: low
authoredBy: sdlc-reviewer WI-0072
fromRepository: llm
---


## Observed need

Found while reviewing WI-0072 (repository llm, branch WI-0072-agent-output-schema-variants at 3860bb6). It matters once
WI-0072 is on the primary branch.

`agent-definition/v1` requires a non-empty `allowCommands` when `tools` names `run`. `agent-variants/v1` cannot state that
rule, because a variant takes the members it leaves out from the definition. So a definition with `tools: [read]` and
`allowCommands: []` accepts a variant `{ "tools": ["run"] }`.

Probe with such a variant, named `addsRun`:

- `llm agent --agent critic --variant addsRun Go.` exits 2 with `status input_invalid`, code `REQUEST_INVALID`, and the
  usage line followed by "the run tool requires at least one --allow-command." The message names neither the variant nor
  the variants file, and the command line is not what is wrong.
- `runAgent({ agent: 'critic', variant: 'addsRun', ... })` rejects with `CONFIGURATION_INVALID`, "it does not satisfy
  https://schemas.handschuh.dev/llm/agent-definition/v1".

Read from the code, not probed: the check runs on the chosen variant only (`src/run-agent.ts`, `src/cli/agent-command.ts`),
so under a `split` policy such an agent fails only on the runs that draw that variant, and `llm agent -h` lists it as
available.

## Required behavior

An agent whose variants file declares a variant that, applied to the definition, breaks a rule of `agent-definition/v1` is
reported as an invalid configuration that names the variants file and the variant, by the library and the command alike,
whichever variant would be chosen. The decision whether options of the call (`--allow-command`, `allowCommands`) may supply
the missing member belongs to planning; `llm agent --tools run` without an allowlist stays a usage error.

## Scope limits

Scope clause SCOPE-8 (agents). No change to `agent-definition/v1`, to the selection of variants or to records.
