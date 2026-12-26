---
title: "Chat-session store: detect a save that would overwrite a newer session"
priority: medium
authoredBy: langgraph-exec review session, revised by sdlc-claude-entry
fromRepository: langgraph-exec
---


Replaces draft `langgraph-exec-session-save-conflict`.

## Observed need

`ChatSessionStore.save` (`src/chat-session-store.ts`) replaces the whole session and resolves to nothing. The
file-backed store writes a temporary file and renames it, so a file is never half written, but two callers that load the
same session and each save a turn lose one turn without an error.

Reproduced on master at f9e589a (v0.7.0) on 2026-12-25 with `createMemoryChatSessionStore`: a session with history `0`
was loaded twice, one copy was saved with turn `A` and then the other with turn `B`. The stored history was `0, B`, and
neither save reported an error. The original draft reports the same result for a `file` store on 2026-12-23.

`docs/library.md` says that callers must serialize the turns of one session object. That does not cover two processes.
langgraph-exec plans sessions shared between workflow nodes, retries and resumed runs, where this can happen.

## Required behavior

- A caller can make a save conditional on the session being unchanged since it was loaded, and gets a distinct error when
  it is not. The stored session stays as it was.
- A caller can create a session only if its chat ID is unused, with a distinct error when it is used.
- A save without a condition behaves as today, which rule S3 of the shared conformance suite requires.
- The built-in file stores and the in-memory store all support the condition.
- The shared suite `chatSessionStoreConformance` tests it, with two writers. A custom store that does not support the
  condition says so and never ignores it silently; the suite has a defined result for such a store.

## Scope limits

- No queue, no merge of histories, no lock service.
- Any changed stored shape is a new schema version.
- Whether `llm -c` and `llm agent -c` use the condition themselves is for planning to decide.

## Guidelines

SCOPE-9 (keeping data between calls). CONSTRAINT-4 asks for it directly: "data that changes carries a version, and a
conflicting save is a distinct error." CONSTRAINT-5 requires the in-memory implementation and the shared test suite.
CONSTRAINT-2 keeps file paths out of the new error.
