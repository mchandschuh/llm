# Budgets

Limits that refuse a run before the provider is called.

## Budgets

Budgets limit spend by refusing a run before the provider is called. They are
declared in the member `budgets` of `config.json`, which is read from
`<working directory>/.config`, then `~/.llm`, then the directory `LLM_CONFIG`
names, like the `runStore` member; the layers merge member by member, each
later layer winning, so a later layer can change one limit of a budget declared
in an earlier one. `budgets` is an object whose members are named budgets:

```json
{
  "budgets": {
    "daily": { "period": "1d", "maxRuns": 200, "maxTokens": 2000000, "maxCostUsd": 5 },
    "summaries": { "request": "summarize", "period": "1h", "maxRuns": 20 },
    "cap": { "maxCallCostUsd": 0.5 }
  }
}
```

A budget without `request` is global and applies to every run: `complete`, every
chat turn, `completeRequest` and all the CLI completion commands. A budget with
`request` applies only to `completeRequest` calls for that request name, so to
`llm req` and `llm summarize` (request `summarize`), and counts only the runs
of that request. Its members are:

| Member | Value |
| --- | --- |
| `request` | A non-empty request name. |
| `period` | A positive integer followed by `h` (hours) or `d` (days), such as `1h`, `1d` or `30d`; the period ends now. Required with `maxRuns`, `maxTokens` or `maxCostUsd`. |
| `maxRuns` | The most runs in the period, a non-negative integer. |
| `maxTokens` | The most tokens in the period, a non-negative integer: the sum of `inputTokens`, `outputTokens`, `cacheReadTokens` and `cacheWriteTokens`. |
| `maxCostUsd` | The most cost in the period, a non-negative number of US dollars: the sum of the provider-reported USD costs. |
| `maxCallCostUsd` | The most one provider call may cost, a positive number of US dollars (see below). |

A budget sets at least one of the four limits and no other member. Without a
`budgets` member there are no budgets. A `budgets` value that breaks these
rules, or a `config.json` that cannot be read, makes the call fail before the
provider is validated or called: `complete` and chat turns return status
`configuration_error` with one `CONFIGURATION_INVALID` error that names
`budgets`, and `completeRequest` rejects with that code.

Before a run validates or calls the provider, the spend of each budget that
applies is computed from the run store the call appends its record to (the
`runStore` option, otherwise the configured store; see [The run store](run-records.md#the-run-store)) over
the valid records whose `startedAt` lies in the period ending now. A refused
run (status `budget_exceeded`) is not counted. The run is refused when the runs
reach `maxRuns`, the tokens reach `maxTokens` or the cost reaches `maxCostUsd`
(spend at or over the limit, so `maxRuns` 0 refuses every run).
Runs of unknown cost count toward run and token limits only.
A record with `aggregatesChildRuns` (the record of an agent run) counts as
a run and adds no tokens and no cost: its child runs add them, once.
A cost is added only when the provider reported it in USD; llm estimates no
cost from tokens. The store is
read only when a budget with `maxRuns`, `maxTokens` or `maxCostUsd` applies, and
a store that does not exist yet holds no runs. Nothing locks
the store or reserves spend, so two processes that check a budget at the same
time may both start their runs.

What such a call does when the store is unavailable or slow:

- **Unavailable.** When the store cannot be resolved, an adapter that cannot be
  loaded included, or its `iterate` rejects, the run is not started, because the
  budget cannot be checked: `complete` returns `configuration_error` with one
  error (`CONFIGURATION_INVALID` for a store that cannot be resolved,
  `SOURCE_RESOLUTION_FAILED` for a failed read), and `completeRequest` rejects
  with an `LlmFailure` of that code. The provider is not called.
- **Slow.** The call waits for the read, and no request reaches the provider
  while it is pending. llm sets no time limit of its own on this read. A store
  bounds its own operations, and a store that gives up rejects, which is the
  unavailable case. Aborting the signal of the call ends the wait without a provider call.
  `complete` then returns status `cancelled` with one `CANCELLED` error and
  `completeRequest` rejects with that code, and the run is recorded as cancelled;
  the call still waits for the store to append that record.

A refused run makes no provider call. `complete` and chat turns return a
response/v3 ([`schemas/response/v3/response.schema.json`](../schemas/response/v3/response.schema.json))
with status `budget_exceeded`, `output` null and one
`BUDGET_EXCEEDED` error of phase `budget` whose message names the budget, its
period, the limit and the current spend; `completeRequest` rejects with an
`LlmFailure` of code `BUDGET_EXCEEDED` and that message. `llm <request.json>`,
`llm -p`, `llm -c` and `llm <prompt>` print the response on stderr and exit 1,
as they print every non-success response; `llm req` and `llm summarize` print
`{ "status": "budget_exceeded", "errors": [ { "code": "BUDGET_EXCEEDED", "phase": "budget", "message": "..." } ] }`
on stderr, print nothing on stdout and exit 1. The refusal is itself recorded
with status `budget_exceeded` and `errorCodes` `["BUDGET_EXCEEDED"]`.

Every provider request of a call to which budgets with `maxTokens` or
`maxCostUsd` apply carries `remainingBudget`, so that a provider can stop early:
`tokens` is the smallest `maxTokens` less token spend, and `costUsd` the smallest
`maxCostUsd` less cost spend. A run that made no provider call counts as zero
cost. Without a caller limit (below), `costUsd` is absent when a run counted
toward one of those cost budgets made a provider call and has no reported USD
cost, because what was spent is then not known. Both are taken when the call is
checked, so the attempts of one call see the same values.

`maxCallCostUsd` caps each provider call of the runs the budget applies to,
where the provider has a mechanism for it. The claude provider passes the
smaller of `maxCallCostUsd` (the smallest value of the budgets that apply) and
`remainingBudget.costUsd`, of those present, to the claude CLI as
`--max-budget-usd`, and passes no such argument when neither is present; what the
claude CLI does when a call reaches the cap is its own behavior. No other
provider has such a mechanism, so the openrouter provider sends nothing for
either. A budget with only
`maxCallCostUsd` needs no `period` and never refuses a run.

### A caller's limit for one call

`complete` and `completeRequest` take the option `remainingBudget`, for a caller
that enforces a limit of its own, such as a workflow engine with a limit for a
whole run: what that caller has left for this call. Its members are all
optional: `tokens` (a number), `costUsd` (a number of US dollars) and `deadline`
(a `Date`).

```js
const response = await complete(request, {
  remainingBudget: { tokens: 20000, costUsd: 0.5, deadline: new Date(Date.now() + 60_000) },
});
```

The smallest of the caller's limit and the configured budgets is sent to the
provider. For `tokens` and for `costUsd`, every provider request of the call
carries in `remainingBudget` the smaller of the caller's value and what is left
of the configured budgets, or the only one of the two that is known, and it
carries the caller's `deadline`. So with a caller limit, `remainingBudget` is
present also without a configured token or cost budget, and `costUsd` holds the
caller's value when what is left of a configured cost budget is not known.
`maxCallCostUsd` stays a member of its own. llm estimates no cost from tokens.
Of the built-in providers only the claude provider acts on these values, on
`costUsd`, as described above; none acts on `tokens` or `deadline`.

A caller limit that is used up refuses the call before the provider. It is used
up when `tokens` or `costUsd` is 0 or less, or `deadline` is not after the
current time, whatever the configured budgets leave. The call ends as a run that
a budget refuses does (status `budget_exceeded`, error `BUDGET_EXCEEDED` of
phase `budget`, recorded), and the message names the member of the caller's
limit instead of a budget, its period and its spend. A `remainingBudget` that
is not an object, a `tokens` or `costUsd` that is not a finite number, or a
`deadline` that is not a valid `Date`, refuses the call as invalid input:
`complete` returns status `input_invalid` with one `REQUEST_INVALID` error, and
`completeRequest` rejects with that code. A caller limit that is invalid or used
up refuses the call before the budget configuration is read.

A caller limit is checked before the `budgets` value of `config.json`: a
`budgets` value that breaks the rules does not change how a call whose caller
limit is used up or invalid ends. For `completeRequest`, a `config.json` that
cannot be read, or that does not contain an object, is reported before the
caller limit is checked: the call rejects with `CONFIGURATION_INVALID` whatever
the caller limit is.

The limit is checked once, before the first provider request, so the attempts of
one call see the same values. llm does not stop a call in flight at the
deadline. A caller that has to end one passes `signal`, for example
`AbortSignal.timeout(60_000)`. Chat sessions, `llm agent`, `llm eval` and the
CLI take no caller limit.

`npm test` keeps the budgets of the developer's configuration out of the test
processes through `tests/support/budget-guard.ts`, which gives them a new empty
home and removes `LLM_CONFIG`.
