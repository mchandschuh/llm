# Following a call

What a caller can observe while a call runs, and how to stop it.

## Following a call: events, outcome and cancellation

`complete` and `completeRequest` take an `observer`, a `CallObserver`, that
receives each event of the call, in order:

```js
import { complete } from '@mchandschuh/llm';

const response = await complete(request, {
  operationId: 'op-42',
  observer: async (event) => ledger.write(event),
});
```

llm waits for a returned promise to settle before it continues, so what the
observer stores before an attempt is stored before the provider has the
attempt. An observer that throws or rejects changes nothing about the call: its
result or rejection, its run record and the later events are the same. A call
without an observer behaves as before.

An event is a closed object of
[`schemas/call-event/v1/call-event.schema.json`](../schemas/call-event/v1/call-event.schema.json)
(`CALL_EVENT_SCHEMA`; the TypeScript type `CallEvent` is a union discriminated
by `type`). Every event has `schema`, `type`, `runId` (that of the response or
result and of the run record), `operationId` (the option, or `null`) and `at`.

| `type` | When | Further members |
| --- | --- | --- |
| `call-started` | First. | none |
| `attempt-started` | Before llm hands a provider attempt to the provider. | `attempt`, from 1: retries after a failure, correction retries and tool rounds each count. |
| `attempt-ended` | When that attempt settles, before the next one starts. | `attempt`, `result`, `durationMs`, and the `usage` and `cost` the attempt reported. |
| `call-ended` | Last, exactly once, before the call returns or rejects. | `outcome`, `status`, `attempts` (the `attempt-started` events), `durationMs`, `usage`, `cost` and `errorCodes`; `status`, `durationMs`, `usage`, `cost` and `errorCodes` are those of the run record. |

No event holds content: no prompt, parameter value, file content, output, tool
argument, tool result, credential or error message. A missing cost is
`{ "amount": null, "currency": null, "source": "unknown" }`, never 0, and
`usage` holds only the counts that were reported.

An attempt's `result` is one of:

| `result` | Meaning |
| --- | --- |
| `answered` | The provider's `complete` resolved. |
| `unknown` | It rejected while the signal was aborted, with an error that is not an `LlmFailure`, or with `PROVIDER_REQUEST_FAILED` (a transport failure, an error status, a timeout, a CLI failure or an unreadable answer): llm cannot rule out that the provider received and performed the attempt, and there is no answer from it. |
| `failed` | The attempt gave no usable answer and llm is not in doubt about it: it rejected with any other `LlmFailure` while the signal was not aborted, such as `CONFIGURATION_INVALID`, or the signal aborted before the attempt was handed over. |

`failed` alone does not say whether a request was sent.

`outcome` says whether the caller got what the call was for and, if not, whether
llm can rule out that a provider performed an attempt whose answer the caller
does not have. The first rule that applies decides the one final `outcome`:

1. `succeeded`: `complete` returns status `success` or `tool_calls_pending`, or
   `completeRequest` resolves.
2. `unknown`: any attempt of the call has the result `unknown`, whatever
   attempts follow it and whatever the status is.
3. `cancelled`: the call ends with status `cancelled`.
4. `failed`: everything else, including a call that ended before its first
   attempt.

`succeeded` does not say that every attempt was answered: an earlier lost
attempt shows only in its own `attempt-ended` with result `unknown`.

At tag `0.6.0` the earlier rule applies: the last attempt decides, and
`tool_calls_pending` is `failed`.

A call that ends without an `attempt-started` handed nothing to the provider;
from an `attempt-started` on, the provider may have received that attempt. The
one exception llm knows of: a signal that aborts while the observer holds
`attempt-started` stops the attempt, which then ends as `failed` without having
been handed over, and never changes the outcome.

Cancel a call with `signal`. Once it is aborted, `complete` hands no further
attempt to the provider and returns status `cancelled` with one `CANCELLED`
error of phase `cancellation`, also when the attempt in flight rejects. A
`completeRequest` whose signal is aborted before its provider call makes none,
rejects with an `LlmFailure` of code `CANCELLED` and records status `cancelled`;
a rejection of the call in flight is passed on unchanged.

`operationId` is the caller's identifier of the operation a call belongs to, a
non-empty string. Every event carries it, and the run record stores it (as a
run-record/v5 document); it is never put in `tags`. llm does not use it to
detect or suppress a repeated call. Any other value refuses the call before the
provider: `complete` returns status `input_invalid` with one `REQUEST_INVALID`
error, and `completeRequest` rejects with that code.
