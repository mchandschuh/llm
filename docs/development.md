# Developing llm

Working on llm from a checkout.

## Development

```bash
npm ci
npm run typecheck
npm test
# Run only tests whose names match a regular expression. Quote patterns with spaces or shell metacharacters.
npm run test:pattern -- 'provider validation fails'
# Equivalent native Node test-runner form:
npm test -- --test-name-pattern='provider validation fails'
npm run build
```

The CLI is available as `llm` when the user-local npm link is installed. See
[the command line](cli.md), [requests and responses](requests-and-responses.md),
[providers](providers.md) and [the Node.js library](library.md) for the request
and response contracts, CLI usage, provider configuration and library examples.

## Runtime and project commands

- Node.js `>=22` is required.
- The package uses native ESM and TypeScript.
- npm is the repository package manager; `package-lock.json` is authoritative.
- Build output is generated in `dist/` and dependencies are in `node_modules/`;
  both are ignored by Git.

```bash
npm ci
npm run typecheck
npm test
npm run build
```

The installer performs the complete clone-checkout setup, including the user-local
npm link and skill-directory links:

```bash
git clone https://github.com/mchandschuh/llm.git
cd llm
./scripts/install_agent_skill.mjs /path/to/agent-skills
```

Before `npm link` changes the npm prefix (`$HOME/.local` by default), the
installer refuses when the package or command path under the prefix
(`<prefix>/lib/node_modules/@mchandschuh/llm` and `<prefix>/bin/llm`), or a link under
`<agent-skills>/llm/`, belongs to something other than this checkout, or when
`<agent-skills>/llm` exists and is not a directory. The error names each such
path, and a refused run changes nothing under the prefix. A rerun from the same
checkout is accepted. To switch to another checkout, move or remove the named
paths and run that checkout's installer.

The installed command is available as `llm` when `$HOME/.local/bin` is on `PATH`.
Build before invoking the linked command, because `bin/cli.js` loads compiled
modules from `dist/`.
