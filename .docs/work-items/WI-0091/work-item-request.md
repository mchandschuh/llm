---
title: A caller schema with $async is accepted, so invalid answers pass as success and tools run on invalid arguments
priority: medium
authoredBy: sdlc-reviewer WI-0072, revised by sdlc-claude-entry
fromRepository: llm
---


Replaces draft `llm-WI-0072-reviewer-async-output-schema`.

## Observed need

Found while reviewing WI-0072 and reproduced on master at f9e589a (v0.7.0) on 2026-12-25.

`parseSchema` in `src/schema.ts` compiles a caller's schema with Ajv. `$async` is an Ajv keyword: a schema with
`"$async": true` compiles to a validator that returns a promise. `assertMatchesSchema` tests `!loaded.validator(value)`,
and a promise is truthy, so every value passes. The rejected promise is then unhandled.

Probes with the scripted provider, an in-memory run store and an `unhandledRejection` handler installed:

| Schema with `$async: true` | Result |
| --- | --- |
| `outputSchema` of `complete`, `type: object`, answer `"not an object"` | status `success`, `errors` `[]`, one unhandled rejection |
| `outputSchema` of an inline definition given to `runAgent`, `type: object`, answer `"no"` | `stopReason` `final_answer`, `errors` `[]`, one unhandled rejection |
| `taskSchema` of `complete`, `type: string`, task `{ "a": 1 }` | the provider was called, status `success`, one unhandled rejection |
| a tool's `inputSchema`, `required: ["b"]`, arguments `{ "a": 1 }`, `autoInvoke` on | the tool was invoked, status `success`, one unhandled rejection |

The last row matters most: a tool runs on arguments that its schema refuses.

The review of WI-0072 also saw that without a handler the process ends with exit code 1 and
`ValidationError: validation failed`. That was not run again.

Not probed: `agent.outputSchema.json`, the schemas of a request bundle and the schema of an evaluation grader. They
compile through `parseSchema` too (`src/agent-definition.ts`, `src/request-directory.ts`, `src/request.ts`,
`src/eval.ts`).

## Required behavior

- A schema that llm cannot validate synchronously is never treated as satisfied. It is refused as an unusable schema,
  with the code an unusable schema of that kind has today, before any provider call and before any tool runs.
- This holds for every kind of caller schema that `parseSchema` compiles.
- A test fails when the refusal is removed, and covers at least an output schema, a task schema and a tool input schema.

## Scope limits

No change to how schemas without `$async` are compiled or validated, and no new schema dialect.

## Guidelines

SCOPE-11 (structured output validated against caller schemas). The tool case also falls under SCOPE-8 (agents).
