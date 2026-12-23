---
title: Package and release llm through GitHub
priority: medium
authoredBy: sdlc-claude-entry WI-0051
fromRepository: llm
---


## Observed need

llm installs only from a checkout that sits beside `nodejs-common` and `json-schema-authoring`: `package.json` has
`"private": true`, `"nodejs-common": "file:../nodejs-common"` and `"schema-validate": "file:../json-schema-authoring"`.
The owner decided on 2026-12-23 to release through GitHub. This request replaces the draft
`WI-0051-consumption-follow-up`.

## Required behavior

- One command builds a package file that contains everything it needs, including `nodejs-common` and
  `schema-validate`. A one-line step is configured in `package.json`; anything longer is a script under `scripts/`
  that a later sdlc release automation can call. Show that bundling the two `file:` dependencies works; it has not
  been tried.
- A release publishes the package file and an install script to GitHub Releases, and the package to GitHub Packages
  as `@mchandschuh/llm`.
- A GitHub Actions workflow publishes when the owner pushes a version tag. Agents never tag or push.
- A user downloads the files and runs the install script. Its arguments are easy to understand and have sensible
  defaults (a prefix under `~/.local`, a `--prefix` option, `--help`), it refuses to overwrite another program, and it
  ends with a working `llm` command.
- Code in another project can use the libraries by adding the package to that project's own `node_modules`, from the
  downloaded file or from GitHub Packages.
- The release is tested by installing into an empty temporary home with no sibling checkouts, then running `llm` and
  importing the library from a new project.
- A release document explains how to release and how to install, including any GitHub sign-in or token a user needs.
  Whether the repository is public was not checked.

## Scope limits

- No publishing to npmjs.com and no local package registry.
- No decision on how sdlc pins an llm version, and no change to the sdlc repository.
- No compiled binaries: llm stays a Node program.
- A renamed package changes library import paths; update them, and change no exported name or behavior.
