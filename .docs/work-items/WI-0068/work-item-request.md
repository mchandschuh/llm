---
title: Register repository guidelines for llm from its vision
priority: high
authoredBy: genadv planning session
fromRepository: genadv
---

## Observed need

llm has `.docs/vision.md` (a draft of 2026-11-29) but no `.docs/repository-guidelines.md`, so `sdlc guidelines show` reports that the file does not exist and no request for llm can name the scope clause it falls under. Several consumers (langgraph-exec, genadv, vector) are about to file requests here, and rules they rely on (replaceable stores, content-free events) are written down nowhere that sdlc checks.

## Required behavior

- Add `.docs/repository-guidelines.md` in the form `sdlc guidelines validate` accepts (front matter `version`, `updated`, `owner`; the sections Vision, Scope, Bounds, Constraints, Roadmap, Change log).
- Take Vision / Now and Direction from `.docs/vision.md` and the README; do not invent direction the vision does not state.
- State as constraints the persistence rules: one small interface per kind of data, owned by the repository that owns the data; no file path, line number or SQL in an interface, record or error; every write carries an identifier chosen by the caller, so a repeated write is harmless; data that changes carries a version and a conflicting save is a distinct error; each interface ships an in-memory implementation and one shared test suite that every implementation must pass.
- State as constraints the observability rules: every run has an identifier and links to the identifiers beneath it; events carry no content; content (prompts, outputs, transcripts) leaves the process only through an interface a host opted into; a missing cost is recorded as unknown, never as 0.
- Keep `.docs/vision.md`; say in it that the guidelines file is what sdlc checks requests against.

## Done when

- `sdlc guidelines validate` exits 0 for the committed file and `sdlc guidelines show` prints it.
- Every scope, bound and constraint clause is traceable to the vision, the README, or a rule named in this request.
- The owner has approved the text; the item does not turn the acceptance stage on.

## Scope limits

- No code, schema or command changes.
- Does not set the sdlc `acceptance` setting; the owner decides that separately.

## Dependencies

None.

## Context: existing work to read first

- sdlc documents the file in `.docs/work-item-request-acceptance/guidelines.md` and gives a template in `guidelines-template.md` of the same directory (sdlc WI-0154, complete).
- WI-0033 (run store), WI-0009 (chat sessions) and WI-0055 (call events) are where the two rule sets already hold in part.

## Guidelines

This repository has no `.docs/repository-guidelines.md` on its primary branch (checked 2026-12-23 with `sdlc guidelines show`), so no scope clause can be named. This request adds the file. The request should be accepted because it is part of the agreed plan to build genadv on llm and langgraph-exec.

## Origin

Written in the genadv repository while planning genadv across llm, langgraph-exec and genadv. Plan key: LLM-0.
