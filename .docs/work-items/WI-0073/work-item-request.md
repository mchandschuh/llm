---
title: Make the run and chat-session stores fully replaceable
priority: medium
authoredBy: genadv planning session
fromRepository: genadv
---

## Observed need

Run and session data will later live in another system (a vector instance), and consumers must not wait for that system to exist, so every store has to sit behind an interface that a later adapter can implement. Checked at commit dd92721 with scripted calls: a library caller can already register or inject a run store, and a custom store received its record. But the `llm` command cannot load another store type (`LLM_RUN_STORE=vector` gives "Unknown run store implementation: vector."); store settings carry only a type and a directory; the same run ID appended twice to the `jsonl` store is stored twice; the interface reports file names and line numbers; saving a session returns a path; and there is no shared test suite an adapter could run.

## Required behavior

- The command and the library resolve a store adapter by a configured name. Only user-level configuration may name adapter code, never the current directory's configuration, or any checkout could run code.
- Store settings are an open object passed to the adapter, not only a type and a directory.
- A repeated append of the same record is harmless; a different record under the same ID is a distinct error.
- The interfaces expose no file path or line number: an invalid stored record is reported by an opaque location the adapter supplies.
- Ship one conformance suite for run stores and one for chat-session stores in `llm/testing`; the built-in stores pass them.
- Budgets read the store before each call: define and test what a slow or unavailable store does.

## Done when

- The command runs a completion against an adapter named in user configuration, and refuses one named only in the working directory's configuration.
- The conformance suites pass for the `jsonl`, in-memory, `file` and `tempFile` stores.
- No public type of the store interfaces contains a path or a line number.

## Scope limits

- No vector adapter in this repository.
- No migration of existing files.

## Dependencies

None.

## Context: existing work to read first

- WI-0009 (chat sessions), WI-0033 (run store), WI-0036 (signals), WI-0042 (budgets), WI-0043 (pruning), WI-0050 (agent sessions), WI-0052 (testing export).
- Queued draft `langgraph-exec-session-save-conflict` (in `requires-approval`) asks for a save conflict on sessions; it is compatible with this request and can be approved as it is.

## Changes to earlier requirements

- WI-0033_REQ_002 (store interface and configuration): amend openly.

## Guidelines

This repository has no `.docs/repository-guidelines.md` on its primary branch (checked 2026-12-23 with `sdlc guidelines show`), so no scope clause can be named. WI-0068 adds it. The request should be accepted because it is part of the agreed plan to build genadv on llm and langgraph-exec.

## Origin

Written in the genadv repository while planning genadv across llm, langgraph-exec and genadv. Plan key: LLM-7.
