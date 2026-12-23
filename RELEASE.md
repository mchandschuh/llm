# Releasing and installing llm

llm is released through GitHub as `@mchandschuh/llm`. A release is a version tag
`X.Y.Z` and has two things:

- a GitHub Release of that tag with the package file
  `mchandschuh-llm-X.Y.Z.tgz` and the install script `install_llm.mjs`; and
- the same package file published to GitHub Packages
  (`https://npm.pkg.github.com`).

The package file holds everything llm needs at run time, `nodejs-common` and
`schema-validate` included. Nothing is published to npmjs.com.

**Not yet tried on GitHub.** The build and the installation from a package file
are tested by `tests/release.test.ts`. The release workflow has never run, and
no package has been installed from GitHub Packages. What this document says
about GitHub itself (sign-in, tokens, permissions, the `gh` commands) is
GitHub's documented behavior as understood when this was written, not something
tried with this repository.

## How to release

Only the repository owner releases. Agents never tag or push.

### What must hold first

1. The commit to release is on `master`, and `npm run typecheck`, `npm run build`
   and `npm test` pass.
2. **Both sibling repositories are pushed.** The workflow checks out
   `nodejs-common` and `json-schema-authoring` from the default branch on GitHub,
   not your local checkouts, so commits that are only local are not in the
   release, and a build that needs them fails.
3. **The version is set.** This repository's `pre-push` check asks of a release
   push that `package.json` holds the version to release and that an annotated
   tag `X.Y.Z` (no `v`) of the same version is at the tip of `master` and in the
   same push. When the pushed commits complete work items, the check computes
   which version that is and says so if it differs. The version of a published
   package comes from the tag, whatever `package.json` says.
4. **A private sibling repository needs a secret.** The workflow's own token
   reads only this repository. When `nodejs-common` or `json-schema-authoring`
   is a private repository, add a repository secret named
   `SIBLING_REPOSITORIES_TOKEN` to this repository that holds a token with read
   access to the contents of both. When both are public, no secret is needed. A
   private llm repository needs nothing more for the workflow itself, which
   publishes with its own token.

### Push the tag

```bash
git tag --annotate X.Y.Z -m "Release X.Y.Z"
git push origin master X.Y.Z
```

The push of the tag starts `.github/workflows/release.yml`. It installs and
builds the two sibling checkouts and llm, runs the release test
(`tests/release.test.ts`), and then runs
`node scripts/publish_release.mjs X.Y.Z`, which builds the package file, creates
the GitHub Release and publishes to GitHub Packages. When the test fails,
nothing is published. The workflow creates and pushes no tag and no commit.

### When publishing fails

The script creates the GitHub Release before it publishes the package. If
publishing to GitHub Packages fails after the release exists, delete the release
(this keeps the tag) and run the failed workflow again:

```bash
gh release delete X.Y.Z --repo mchandschuh/llm
```

A version that GitHub Packages has accepted cannot be published again; release a
new version instead.

### Building the package file yourself

```bash
npm run package                                   # release/mchandschuh-llm-<package.json version>.tgz
npm run package -- --version X.Y.Z --out <directory>
```

It needs the installed dependencies and both sibling checkouts built. It needs
no registry and publishes nothing.

## How to install

You need Node.js 22 or later with npm. A completion also needs a provider; see
"Providers" in [`README.md`](README.md).

### The `llm` command, from the GitHub Release

The install script supports Linux and macOS.

1. Download `mchandschuh-llm-X.Y.Z.tgz` and `install_llm.mjs` from the release
   into one directory that holds no other llm package file.

   For a public repository no sign-in is needed:

   ```bash
   curl -LO https://github.com/mchandschuh/llm/releases/download/X.Y.Z/mchandschuh-llm-X.Y.Z.tgz
   curl -LO https://github.com/mchandschuh/llm/releases/download/X.Y.Z/install_llm.mjs
   ```

   For a private repository, sign in to GitHub with an account that can read it:
   download both files in the browser, or with the GitHub CLI:

   ```bash
   gh auth login
   gh release download X.Y.Z --repo mchandschuh/llm --pattern '*.tgz' --pattern install_llm.mjs
   ```

2. Run the script:

   ```bash
   node install_llm.mjs                     # installs under ~/.local; the command is ~/.local/bin/llm
   node install_llm.mjs --prefix <dir>      # installs under <dir> instead
   node install_llm.mjs --help
   ```

The script uses no registry and no network. It succeeds only when the installed
`llm` runs. It does not overwrite another program: when `<prefix>/bin/llm` or
`<prefix>/lib/node_modules/@mchandschuh/llm` holds something else, it names that
path and changes nothing. Another tool that is also called `llm` is such a case;
choose another `--prefix`. So is a checkout that was registered with npm under
the old name `llm`; see "Agent skill installation" in [`README.md`](README.md).
Add `<prefix>/bin` to your `PATH` if it is not on it.

To upgrade, download the files of the new release and run the script again for
the same prefix. To remove llm:

```bash
npm uninstall --global --prefix "$HOME/.local" @mchandschuh/llm
```

### The library, from the downloaded package file

Download the package file as above (a private repository needs the same
sign-in), keep it somewhere the project can keep referring to, and add it to the
project's own `node_modules`:

```bash
npm install ./vendor/mchandschuh-llm-X.Y.Z.tgz
```

npm records the file's path in the project's `package.json`. No registry, token
or registry setting is needed. The project then imports
`@mchandschuh/llm` and `@mchandschuh/llm/testing`.

### The library, from GitHub Packages

GitHub Packages asks for a token to install, also when the repository is public:
a GitHub personal access token (classic) with the `read:packages` scope. For a
private repository the account must also have read access to the repository or
the package, and the token may need the `repo` scope as well.

1. Put the registry setting for the scope in the project's `.npmrc`, and the
   token in an environment variable (do not commit a token):

   ```ini
   @mchandschuh:registry=https://npm.pkg.github.com
   //npm.pkg.github.com/:_authToken=${GITHUB_PACKAGES_TOKEN}
   ```

2. Install:

   ```bash
   GITHUB_PACKAGES_TOKEN=<your token> npm install @mchandschuh/llm
   ```

npm ignores a project's `.npmrc` for a global installation. With the same two
lines in your user `~/.npmrc` instead,
`npm install --global --prefix "$HOME/.local" @mchandschuh/llm` installs the
command, without the checks of the install script.

### Point llm at the installed requests

The installation holds llm's request directory. `llm req` reads requests from
the directories named in `~/.llm/config.json`, which must be absolute paths
(`~` is not expanded):

```json
{ "requestsDirectory": "/home/you/.local/lib/node_modules/@mchandschuh/llm/requests" }
```

For a `--prefix` installation use
`<prefix>/lib/node_modules/@mchandschuh/llm/requests`, and in a project
`<project>/node_modules/@mchandschuh/llm/requests`. If you already have request
directories of your own, list this one with them in `requestDirectories`. Check
it without calling a provider:

```bash
llm req summarize --p-content 'Some text.' --dry-run
```
