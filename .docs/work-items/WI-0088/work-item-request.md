---
title: Retire requests/decisions.md D12 (human confirmation for requests/README.md edits) and the test that enforces it
priority: medium
authoredBy: sdlc-reviewer WI-0069, revised by sdlc-claude-entry
fromRepository: llm
---


Replaces draft `llm-WI-0069-reviewer-retire-d12`.

## Observed need

Commit 23c0933, authored as Michael Handschuh and on master, reads: "I confirm the three-place edit. I am also revoking
the human-confirmation rule (D12)." Checked on master at f9e589a (v0.7.0), the revocation is recorded only in that commit
and, quoted, in the decision entry D22, which adds that "The text of D12 is left as it is". So:

- D12 in `requests/decisions.md` still says that all work-item records and tasks must state that explicit human operator
  confirmation is required before modifying `requests/README.md`;
- the test `WI-0029-10000000_TC-DOCUMENTATION-AND-CONTRACT` in `tests/request-directories.test.ts` still admits changes to
  `requests/README.md` only within a list of confirmed line ranges (`confirmed`), which every later contract edit outside
  those ranges has to extend.

A planner that reads D12 will keep writing the confirmation requirement and stop for the operator.

## Required behavior

- D12 says that it is revoked, when and by whom, and cites commit 23c0933.
- The test no longer limits which lines of `requests/README.md` may change: the list of confirmed ranges and the
  assertion that uses it are removed. The rest of the test case stays.
- No other test or rule demands an operator confirmation for an edit of `requests/README.md`.

The commit does not mention the test. The operator's approval of this draft is the decision that the range list goes away
with the rule; without that approval only the first point is supported by the commit.

## Scope limits

- No change to the content of `requests/README.md`, and none to other decision entries: D20 to D22 keep their record of
  the confirmations that were given.
- The assertion that names the files changed under `requests/` is not part of the rule. Planning says whether it stays.

## Guidelines

No scope clause covers this: it is a rule of how this repository is changed, not a feature. It should be accepted because
the operator revoked the rule and the repository still states and enforces it.
