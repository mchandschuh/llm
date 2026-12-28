/**
 * scripts/install_agent_skill.mjs refuses a skills `llm` directory that is a symbolic link before `npm link`.
 *
 * Every installer run here uses a copy of the script in a temporary Git checkout, with HOME, the npm prefix, cache and
 * configuration files and the skills directory below one temporary directory. No run installs into this repository or
 * reaches the user's HOME, skills directories or npm prefix.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const installer = resolve(process.cwd(), 'scripts', 'install_agent_skill.mjs');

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
  const root = await realpath(await mkdtemp(join(tmpdir(), 'llm-installer-')));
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

/** A Git checkout of a package named llm, without dependencies, holding a copy of the installer. */
async function createCheckout(sandbox: Sandbox, name: string): Promise<string> {
  const checkout = join(sandbox.root, name);
  for (const directory of ['scripts', 'bin', 'schemas']) await mkdir(join(checkout, directory), { recursive: true });
  await copyFile(installer, join(checkout, 'scripts', 'install_agent_skill.mjs'));
  await writeFile(join(checkout, 'package.json'), JSON.stringify({
    name: 'llm',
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

/**
 * Run the installer with the skills llm path a symbolic link, and require a refusal that lists that path itself as a
 * refused path (a line of its own, not only a path below it), ran no `npm link` and left the npm prefix as it was.
 */
async function assertRefusedSkillDirectory(sandbox: Sandbox, checkout: string, skills: string, prefix: string, skillDirectory: string): Promise<void> {
  const before = await listing(prefix);
  const run = await install(sandbox, checkout, skills, prefix);
  assert.notEqual(run.code, 0, `the installer accepted the symbolic link ${skillDirectory}`);
  assert.ok(run.stderr.split('\n').includes(`  ${skillDirectory}`), `stderr must list ${skillDirectory} itself as a refused path: ${run.stderr}`);
  assert.doesNotMatch(run.npmCommands, /^link\b/mu, 'npm link must not run');
  assert.deepEqual(await listing(prefix), before, 'the npm prefix must be unchanged');
}

// SDLC-TEST-CASE: WI-0093-10000000_TC-SKILL-DIRECTORY-LINK
test('WI-0093-10000000_TC-SKILL-DIRECTORY-LINK the installer refuses a symbolic link to a directory at the skills llm path before npm link', async () => {
  await withSandbox(async (sandbox) => {
    const checkout = await createCheckout(sandbox, 'checkout-a');
    const emptyTarget = join(sandbox.root, 'empty-target');
    await mkdir(emptyTarget);
    const skills = join(sandbox.root, 'skills');
    await mkdir(skills);
    const skillDirectory = join(skills, 'llm');
    await symlink(emptyTarget, skillDirectory, 'dir');

    await assertRefusedSkillDirectory(sandbox, checkout, skills, join(sandbox.root, 'prefix'), skillDirectory);
  });
});
