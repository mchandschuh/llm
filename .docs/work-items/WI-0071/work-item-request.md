---
title: Agent library API with injected stores and a live transcript observer
priority: medium
authoredBy: genadv planning session
fromRepository: genadv
---

## Observed need

`llm agent` is a command; the functions behind it are not a supported library surface. WI-0047, WI-0049 and WI-0050 each excluded library exports from their own scope, so a host such as langgraph-exec cannot run a named agent in-process, give it its own run and session stores, or follow what it is doing. The queued request draft `langgraph-exec-agent-library-api` in this repository asks for the export; this request replaces that draft and adds two things it lacks. Observability matters most here: an agent runs many rounds, and a monitor must be able to follow its transcript while it runs, not after.

## Required behavior

- Export a stable function that runs a named agent or an inline agent definition with: workspace, tool selection, allowlist, round limit, provider settings, `signal`, tags and `operationId`.
- Accept injected run and chat-session stores, so that a host decides where records and sessions live.
- Accept an observer that receives, live and in order, one event per round and per tool call. By default the events carry no content (names, digests, durations, usage, outcome), like call-event/v1.
- With an explicit opt-in, the observer also receives the transcript: each assistant message, tool call arguments and tool result. The opt-in is per call, never a default, and the run records are unchanged by it.
- State in this request's work item that the library export is now intended, since three earlier items excluded it.

## Done when

- A test runs an agent through the exported function with a scripted provider and in-memory stores and finds every record in the injected stores and none on disk.
- The observer receives the round and tool events before the run returns, in order; without the opt-in no event contains a prompt, an argument value or a result.
- With the opt-in, the transcript items equal the session history the run saved.
- The export is listed in the README "Library API" tiers of WI-0051.

## Scope limits

- No new agent capability, tool or prompt.
- No change to the `llm agent` command's output or exit statuses.

## Dependencies

None.

## Context: existing work to read first

- WI-0047 to WI-0050 (agent loop, definitions, child runs, sessions), WI-0051 (public API tiers), WI-0055 and WI-0063 (call events), WI-0061 (exported types; complete).
- Queued draft `langgraph-exec-agent-library-api` (in `requires-approval`): superseded by this request; reject it when this is filed.

## Guidelines

This repository has no `.docs/repository-guidelines.md` on its primary branch (checked 2026-12-23 with `sdlc guidelines show`), so no scope clause can be named. WI-0068 adds it. The request should be accepted because it is part of the agreed plan to build genadv on llm and langgraph-exec.

## Origin

Written in the genadv repository while planning genadv across llm, langgraph-exec and genadv. Plan key: LLM-4.
