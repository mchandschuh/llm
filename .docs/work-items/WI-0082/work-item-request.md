---
title: llm -c reports and records a chat-session store that cannot be resolved as input_invalid
priority: low
authoredBy: sdlc-reviewer WI-0073, revised by sdlc-claude-entry
fromRepository: llm
---


Replaces draft `WI-0073-reviewer-chat-store-error-status`.

## Observed need

Reproduced on master at f9e589a (v0.7.0) on 2026-12-25 with the built CLI, an isolated `HOME` and
`LLM_CHAT_SESSION_STORE=nope`. `llm -c hello` exits 1 and writes:

```
{"status":"input_invalid","errors":[{"code":"REQUEST_INVALID","phase":"request","message":"Unknown chat session store implementation: nope."}]}
```

The run record it appends says the same: `status` `input_invalid`, `errorCodes` `["REQUEST_INVALID"]`.

The failure is a configuration error. The catch block of `runChatCommand` in `src/cli/chat-command.ts` prints and records
every error it catches as `input_invalid` / `REQUEST_INVALID`, whatever its code, although the error it holds has the code
`CONFIGURATION_INVALID` and the block already tells that case apart to choose the exit status. An adapter module of
WI-0073 that is missing or fails to load takes the same path (read from the code, not run). A script that reads `status`
or `code`, and a user who filters `llm runs --status`, is told that the request was wrong.

`llm agent -c` reports the same failure as `configuration_error` (`src/cli/agent-command.ts`, read, not run).

## Required behavior

- `llm -c`, and the chat turns that share this path, report a chat-session store that cannot be resolved as
  `configuration_error` with code `CONFIGURATION_INVALID` and phase `configuration`.
- The run record of that invocation has the same status and code.
- The exit status stays 1, and the other errors of the command stay as they are.
- A test covers the printed error and the run record.

## Scope limits

- Only the classification of a store that cannot be resolved. No change to stores, schemas or configuration.
- WI-0073_REQ_001 says each caller handles such a failure "as it handles a store that cannot be resolved today". Planning
  decides whether this work item has to declare an amendment of it.

## Guidelines

SCOPE-9 (chat sessions and the pluggable stores that hold them). The run record part falls under SCOPE-3 (monitoring
runs).
