/**
 * scripts/install_agent_skill.mjs guards the package path under the name in package.json.
 *
 * The fixture checkout here is a package named @mchandschuh/llm. Every installer run uses a copy of the script in
 * a temporary Git checkout, with HOME, the npm prefix, cache and configuration files and the skills directory below
 * one temporary directory. No run installs into this repository or reaches the user's HOME, skills directories or npm
 * prefix. The fixture of tests/install-agent-skill.test.ts, a package named llm, stays as it is.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const installer = resolve(process.cwd(), 'scripts', 'install_agent_skill.mjs');
const packageName = '@mchandschuh/llm';

interface Sandbox {
  readonly root: string;
  readonly environment: NodeJS.ProcessEnv;
}

interface InstallerRun {
  readonly code: number;
  readonly stderr: string;
  /** The arguments of every `npm` command the installer ran, one command per line. */
  readonly npmCommands: string;
}

async function findNpm(): Promise<string> {
  for (const directory of (process.env['PATH'] ?? '').split(delimiter)) {
    const candidate = join(directory, 'npm');
    if (await lstat(candidate).then(() => true, () => false)) return candidate;
  }
  throw new Error('npm is not on PATH');
}

/** Run `inspect` with a temporary directory and an environment that names nothing outside it. */
async function withSandbox(inspect: (sandbox: Sandbox) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'llm-installer-scoped-')));
  try {
    // `npm test` exports npm_config_* values that point into the user's HOME, and a Git hook exports GIT_*.
    const inherited = Object.entries(process.env).filter(([name]) => !/^(npm_|git_|agent_npm_prefix$|init_cwd$)/iu.test(name));
    const wrappers = join(root, 'wrappers');
    await mkdir(wrappers);
    await writeFile(join(wrappers, 'npm'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$NPM_COMMAND_LOG"\nexec '${await findNpm()}' "$@"\n`);
    await chmod(join(wrappers, 'npm'), 0o755);
    await mkdir(join(root, 'home'));
    const environment: NodeJS.ProcessEnv = {
      ...Object.fromEntries(inherited),
      PATH: `${wrappers}${delimiter}${process.env['PATH'] ?? ''}`,
      HOME: join(root, 'home'),
      npm_config_cache: join(root, 'npm-cache'),
      npm_config_userconfig: join(root, 'user-npmrc'),
      npm_config_globalconfig: join(root, 'global-npmrc'),
      npm_config_offline: 'true',
      npm_config_audit: 'false',
      npm_config_fund: 'false',
      npm_config_update_notifier: 'false',
    };
    await inspect({ root, environment });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** A Git checkout of the scoped package, without dependencies, holding a copy of the installer. */
async function createCheckout(sandbox: Sandbox, name: string): Promise<string> {
  const checkout = join(sandbox.root, name);
  for (const directory of ['scripts', 'bin', 'schemas']) await mkdir(join(checkout, directory), { recursive: true });
  await copyFile(installer, join(checkout, 'scripts', 'install_agent_skill.mjs'));
  await writeFile(join(checkout, 'package.json'), JSON.stringify({
    name: packageName,
    version: '1.0.0',
    bin: { llm: './bin/cli.js' },
    scripts: { build: "node -e \"require('node:fs').mkdirSync('dist', { recursive: true })\"" },
  }));
  await writeFile(join(checkout, 'bin', 'cli.js'), '#!/usr/bin/env node\n');
  await chmod(join(checkout, 'bin', 'cli.js'), 0o755);
  await writeFile(join(checkout, 'SKILL.md'), '# llm\n');
  await writeFile(join(checkout, 'schemas', 'example.json'), '{}\n');
  await execFileAsync('git', ['init', '--quiet'], { cwd: checkout, env: sandbox.environment });
  return checkout;
}

let runs = 0;

async function install(sandbox: Sandbox, checkout: string, skills: string, prefix: string): Promise<InstallerRun> {
  runs += 1;
  const log = join(sandbox.root, `npm-commands-${runs}.log`);
  await writeFile(log, '');
  const environment = { ...sandbox.environment, AGENT_NPM_PREFIX: prefix, NPM_COMMAND_LOG: log };
  let code = 0;
  let stderr = '';
  try {
    ({ stderr } = await execFileAsync(process.execPath, [join(checkout, 'scripts', 'install_agent_skill.mjs'), skills], { cwd: checkout, env: environment }));
  } catch (error) {
    const failure = error as { code?: unknown; stderr?: string };
    if (typeof failure.code !== 'number') throw error;
    code = failure.code;
    stderr = failure.stderr ?? '';
  }
  return { code, stderr, npmCommands: await readFile(log, 'utf8') };
}

/** Every entry below `directory` with its type and its link target or file content; links are not followed. */
async function listing(directory: string): Promise<string[]> {
  const info = await lstat(directory).catch(() => undefined);
  if (info === undefined) return [];
  const entries: string[] = [];
  const visit = async (path: string): Promise<void> => {
    const name = relative(directory, path) || '.';
    const entry = await lstat(path);
    if (entry.isSymbolicLink()) entries.push(`${name} link ${await readlink(path)}`);
    else if (entry.isDirectory()) {
      entries.push(`${name} directory`);
      for (const child of (await readdir(path)).sort()) await visit(join(path, child));
    } else entries.push(`${name} file ${await readFile(path, 'utf8')}`);
  };
  await visit(directory);
  return entries;
}

// SDLC-TEST-CASE: WI-0078-10000000_TC-SCOPED-FOREIGN-PACKAGE
test('WI-0078-10000000_TC-SCOPED-FOREIGN-PACKAGE the installer refuses a foreign directory at the scoped package path before npm link', async () => {
  await withSandbox(async (sandbox) => {
    const checkout = await createCheckout(sandbox, 'checkout-scoped');
    const prefix = join(sandbox.root, 'prefix');
    const skills = join(sandbox.root, 'skills');
    const foreign = join(prefix, 'lib', 'node_modules', '@mchandschuh', 'llm');
    await mkdir(foreign, { recursive: true });
    await writeFile(join(foreign, 'package.json'), JSON.stringify({ name: packageName, version: '9.9.9' }));
    await writeFile(join(foreign, 'mine.txt'), 'mine\n');
    const before = await listing(prefix);

    const run = await install(sandbox, checkout, skills, prefix);
    assert.notEqual(run.code, 0, `the installer accepted ${foreign}`);
    assert.ok(run.stderr.includes(foreign), `stderr must name ${foreign}: ${run.stderr}`);
    assert.doesNotMatch(run.npmCommands, /^link\b/mu, 'npm link must not run');
    assert.deepEqual(await listing(prefix), before, 'the prefix must be unchanged');
    assert.equal(await readFile(join(foreign, 'mine.txt'), 'utf8'), 'mine\n');
    assert.deepEqual(await listing(skills), [], 'the skills directory must not be created');
  });
});

// SDLC-TEST-CASE: WI-0078-10000000_TC-OLD-NAME-NOT-INSPECTED
test('WI-0078-10000000_TC-OLD-NAME-NOT-INSPECTED the installer accepts a foreign directory at the old package path for a package named @mchandschuh/llm', async () => {
  await withSandbox(async (sandbox) => {
    const checkout = await createCheckout(sandbox, 'checkout-old-name');
    const prefix = join(sandbox.root, 'prefix');
    const skills = join(sandbox.root, 'skills');
    const oldPath = join(prefix, 'lib', 'node_modules', 'llm');
    await mkdir(oldPath, { recursive: true });
    await writeFile(join(oldPath, 'mine.txt'), 'mine\n');
    const before = await listing(oldPath);

    const run = await install(sandbox, checkout, skills, prefix);
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.npmCommands, /^link\b/mu, 'npm link must run');
    assert.equal(await realpath(join(prefix, 'lib', 'node_modules', '@mchandschuh', 'llm')), checkout);
    assert.equal(await realpath(join(prefix, 'bin', 'llm')), join(checkout, 'bin', 'cli.js'));
    assert.deepEqual(await listing(oldPath), before, 'the foreign directory at the old path must be unchanged');
    assert.equal(await readFile(join(oldPath, 'mine.txt'), 'utf8'), 'mine\n');
    for (const name of ['SKILL.md', 'schemas']) {
      const link = join(skills, 'llm', name);
      assert.ok((await lstat(link)).isSymbolicLink(), `${link} must be a link`);
      assert.equal(await realpath(link), join(checkout, name));
    }
  });
});
