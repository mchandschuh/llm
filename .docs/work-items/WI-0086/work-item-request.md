---
title: Ship the reference under docs/ with the installed llm package
priority: medium
authoredBy: sdlc-reviewer WI-0066, revised by sdlc-claude-entry
fromRepository: llm
---


Replaces draft `llm-WI-0066-reviewer-docs-in-package`.

## Observed need

WI-0066 moved the detailed reference from README.md and SKILL.md into 14 files under `docs/`. The package does not hold
them. Checked on master at f9e589a (v0.7.0) on 2026-12-25: `files` in `package.json` is `bin/`, `dist/`, `schemas/` and
`requests/`, and `npm pack --dry-run` lists no path under `docs/`.

So in an installed package every README.md link into `docs/` leads nowhere, and the reference that the installed README.md
used to hold is no longer installed. README.md also links `RELEASE.md` and `SKILL.md`, which `files` does not name either.

Shipping `docs/` alone moves the problem: files under `docs/` link `../samples/...` (`docs/library.md`, `docs/testing.md`,
`docs/quality-signals.md`) and `../RELEASE.md` (`docs/library.md`), which `files` does not name.

WI-0066 could not change this, because its non-goals exclude `package.json` and `scripts/build_package.mjs`. Version 0.7.0
is tagged in this state; whether a release of it was published was not checked.

## Required behavior

- A person who has only the installed package can reach the reference that its README.md points to: either the package
  holds `docs/`, or the packaged README.md links a location that a reader of an installed package can open.
- Every relative link of the packaged README.md, and of every packaged file under `docs/`, resolves inside the package.
  The links to `RELEASE.md`, `SKILL.md` and `samples/` are included in this.
- A test proves both against the built package file.

## Scope limits

- Packaging and links only; no change to llm behavior or to what the documents say otherwise.
- No publishing, tagging or release.

## Guidelines

SCOPE-10 (using llm from other programs: a supported way to consume the package).
