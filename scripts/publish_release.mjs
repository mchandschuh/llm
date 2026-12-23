#!/usr/bin/env node
// Publish the release of one version tag: build the package file with the tag as
// its version, put it and the install script on the GitHub Release of the tag,
// and publish it to GitHub Packages. .github/workflows/release.yml calls it for a
// pushed tag, and a later release automation can call it too. It needs `gh`
// (token in GH_TOKEN) and npm (authentication for npm.pkg.github.com in the npm
// configuration). It creates and pushes no tag and no commit.

import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REGISTRY = 'https://npm.pkg.github.com';
const TAG_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const USAGE = 'Usage: node scripts/publish_release.mjs <tag>, where <tag> is an existing version tag X.Y.Z (without "v").';

function run(command, args) {
  const result = spawnSync(command, args, { cwd: repositoryRoot, stdio: 'inherit' });
  if (result.error) throw new Error(`${command} could not be started: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${command} ${args.slice(0, 2).join(' ')} failed with exit code ${result.status}.`);
}

async function publish(tag) {
  const out = await mkdtemp(join(tmpdir(), 'llm-release-build-'));
  try {
    run(process.execPath, [join(repositoryRoot, 'scripts/build_package.mjs'), '--version', tag, '--out', out]);
    const packageFile = join(out, `mchandschuh-llm-${tag}.tgz`);
    // --verify-tag makes gh fail for a tag that is not on the remote instead of creating it. The release comes
    // first because a release can be deleted and made again, which a published package version cannot.
    run('gh', ['release', 'create', tag, packageFile, join(repositoryRoot, 'scripts/install_llm.mjs'), '--verify-tag', '--title', tag, '--generate-notes']);
    // Both settings: a registry configured for the scope would win over --registry alone.
    run('npm', ['publish', packageFile, `--registry=${REGISTRY}`, `--@mchandschuh:registry=${REGISTRY}`]);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
if (args.length !== 1 || !TAG_PATTERN.test(args[0])) {
  console.error(`Nothing was published: the one argument must be a version tag X.Y.Z, not ${args.length === 0 ? 'nothing' : JSON.stringify(args.join(' '))}.\n${USAGE}`);
  process.exitCode = 2;
} else {
  try {
    await publish(args[0]);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'The release could not be published.');
    process.exitCode = 1;
  }
}
