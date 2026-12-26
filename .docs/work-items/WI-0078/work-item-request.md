---
title: "Skill installer: record and test the package path under the new name (amends WI-0056)"
priority: low
authoredBy: sdlc-reviewer WI-0065, revised by sdlc-claude-entry
fromRepository: llm
---


Replaces draft `WI-0065-reviewer-skill-installer-package-path`.

## Observed need

Checked on master at f9e589a (v0.7.0). WI-0065, now complete, renamed the package to `@mchandschuh/llm`.
`scripts/install_agent_skill.mjs` takes the package path under the npm prefix from the name in `package.json`
(`linkedPackagePath`), so it now guards `<prefix>/lib/node_modules/@mchandschuh/llm`. The complete work item WI-0056 still
says otherwise:

- WI-0056_REQ_001_AC_001: "When <prefix>/lib/node_modules/llm exists and is not a symbolic link that leads to this
  checkout (...), the installer exits non-zero with an error that names that path, never runs `npm link`, and leaves
  everything under the prefix as it was."
- WI-0056_REQ_002_AC_001 asks for a test with "a prefix whose lib/node_modules/llm is the directory of an unrelated llm
  package".

`sdlc work-item amendments --work-item WI-0056` reports both criteria as in force. It adds only that
WI-0065_REQ_004_AC_003 names them as conflicting, which does not amend them.

No test runs the skill installer with the scoped name: the fixture package of `tests/install-agent-skill.test.ts` is
named `llm`. The refusals at the scoped path in `tests/release.test.ts` are those of the release installer,
`install_llm.mjs`, not of this one.

Observed in the amendment review of WI-0065 on 2026-12-23, not run again: with a package named `@mchandschuh/llm`, in an
isolated HOME and prefix, the skill installer exits 0 beside a foreign directory `<prefix>/lib/node_modules/llm` and leaves
it unchanged, and refuses a foreign directory at `<prefix>/lib/node_modules/@mchandschuh/llm` with exit status 1.

## Required behavior

- A requirement that declares `amends` on WI-0056_REQ_001_AC_001 and WI-0056_REQ_002_AC_001 states the package path the
  skill installer guards under the current package name, and that the path of the old name is no longer inspected.
- A test of the skill installer uses a fixture package named as `package.json` names it and proves that a foreign
  directory at that scoped path is refused, that `npm link` is not run and that the directory is left unchanged.

## Scope limits

- No change to the installer's behavior. If the owner wants the installer to refuse a foreign
  `<prefix>/lib/node_modules/llm` as well, that replaces the first bullet.
- No change to the package name, the two skill links or the installer's argument.

## Guidelines

SCOPE-10 (a supported way to consume the package).
