---
title: "install_agent_skill.mjs: npm link replaces another llm package before any refusal check"
priority: medium
authoredBy: sdlc-reviewer WI-0030
fromRepository: llm
---


## Observed need

Found in repository llm, work item WI-0030 (README installer section), review round 1, on branch
`WI-0030-readme-skill-installer` at `8671eef`, with npm 11.19.0.

`scripts/install_agent_skill.mjs` runs `npm ci`, `npm run build` and `npm link --no-save` (`installPackage()`)
before `installSkill()` calls `ensureDirectory()` and `ensureLink()`. Those checks guard only
`<skills>/llm/`. Nothing guards the npm prefix (`$HOME/.local` by default). Observed with an isolated HOME and
prefix:

- A directory `<prefix>/lib/node_modules/llm` holding an unrelated `package.json` (name `llm`, version 9.9.9) and
  a file `mine.txt`: the installer exited 0, the directory was replaced by a link to the checkout, and `mine.txt`
  was gone. No warning.
- Install from checkout A, then run the installer from checkout B with the same skills directory and prefix: the
  run exited 1 with "Refusing to replace SKILL.md symlink pointing to <A>/SKILL.md", but
  `<prefix>/lib/node_modules/llm` and the `llm` command had already been repointed to B. The skill links still
  point to A.

An unrelated file or symlink at `<prefix>/bin/llm` was safe: npm failed with `EEXIST` and left it in place.

The second case can happen in normal work here, because the repository has many linked worktrees.

## Required behavior

- Before `npm link` changes the prefix, the installer refuses when the package or command path under the prefix,
  or a link under `<skills>/llm/`, belongs to something other than this checkout; a refused run changes nothing
  under the prefix.
- A test proves both cases above with an isolated HOME and prefix.
- README.md and SKILL.md describe the behavior as implemented.

## Scope limits

- No change to the two skill links or to the installer's argument.
- No provider calls; tests never touch the user's HOME, skills directories or npm prefix.
