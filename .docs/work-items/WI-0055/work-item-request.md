---
title: Report the life of a call without its content, including an outcome that is unknown
priority: medium
authoredBy: sdlc-claude-entry (owner's roadmap of 2026-12-17)
fromRepository: vector
---


Roadmap item L02 of Vector's intake roadmap. Needed there by V24 and V25.

## Observed need

A consumer that stops during a call must know whether the provider may have received it. It also needs to connect calls to its own operations without storing prompts or answers.

## Required behavior

- A typed observer for the events of a call and its provider attempts, with timing and no content. Exactly one final outcome per call, which can be "unknown".
- The caller's operation ID is passed through and stays the same across retries. Existing run records and tags stay.
- State truthfully, per provider, whether a past call can be looked up and whether a repeat is safe.
- Pass on cancellation and the remaining budget. Missing cost stays missing, and a parent and its child rounds are not both charged for the same tokens.
- Tests use the scripted provider: cancellation, and an answer lost before it was stored. Marked secrets never appear in an event.

Extends existing events and run records. Coordinate with WI-0042, WI-0044 and WI-0049 (active) and WI-0043 (complete).

Depends on: L01.

## Scope limits

No consumer-specific logic, no background service, no promise that a provider call happens exactly once.
