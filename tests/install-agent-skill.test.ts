/**
 * scripts/install_agent_skill.mjs refuses foreign paths before `npm link`.
 *
 * Every installer run here uses a copy of the script in a temporary Git checkout, with HOME, the npm
 * prefix, cache and configuration files and the skills directory below one temporary directory. No
 * run installs into this repository or reaches the user's HOME, skills directories or npm prefix.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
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

/** Run the installer and require a refusal that names `foreign`, ran no `npm link` and left the prefix as it was. */
async function assertRefused(sandbox: Sandbox, checkout: string, skills: string, prefix: string, foreign: string): Promise<void> {
  const before = await listing(prefix);
  const run = await install(sandbox, checkout, skills, prefix);
  assert.notEqual(run.code, 0, `the installer accepted ${foreign}`);
  assert.ok(run.stderr.includes(foreign), `stderr must name ${foreign}: ${run.stderr}`);
  assert.doesNotMatch(run.npmCommands, /^link\b/mu, 'npm link must not run');
  assert.deepEqual(await listing(prefix), before, 'the prefix must be unchanged');
}

async function assertInstalled(checkout: string, skills: string, prefix: string): Promise<void> {
  assert.equal(await realpath(join(prefix, 'bin', 'llm')), join(checkout, 'bin', 'cli.js'));
  assert.equal(await realpath(join(prefix, 'lib', 'node_modules', 'llm')), checkout);
  for (const name of ['SKILL.md', 'schemas']) {
    const link = join(skills, 'llm', name);
    assert.ok((await lstat(link)).isSymbolicLink(), `${link} must be a link`);
    assert.equal(await realpath(link), join(checkout, name));
  }
}

async function assertSucceeded(sandbox: Sandbox, checkout: string, skills: string, prefix: string): Promise<void> {
  const run = await install(sandbox, checkout, skills, prefix);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.npmCommands, /^link\b/mu, 'npm link must run');
  await assertInstalled(checkout, skills, prefix);
}

// SDLC-TEST-CASE: WI-0056-10000000_TC-FOREIGN-PACKAGE
test('WI-0056-10000000_TC-FOREIGN-PACKAGE the installer refuses a package path of another package or another checkout', async () => {
  await withSandbox(async (sandbox) => {
    const checkout = await createCheckout(sandbox, 'checkout-a');

    const prefix = join(sandbox.root, 'prefix-unrelated');
    const foreign = join(prefix, 'lib', 'node_modules', 'llm');
    await mkdir(foreign, { recursive: true });
    await writeFile(join(foreign, 'package.json'), JSON.stringify({ name: 'llm', version: '9.9.9' }));
    await writeFile(join(foreign, 'mine.txt'), 'mine\n');
    await assertRefused(sandbox, checkout, join(sandbox.root, 'skills-unrelated'), prefix, foreign);
    assert.equal(await readFile(join(foreign, 'mine.txt'), 'utf8'), 'mine\n');

    const other = await createCheckout(sandbox, 'checkout-b');
    const sharedPrefix = join(sandbox.root, 'prefix-other');
    await assertSucceeded(sandbox, other, join(sandbox.root, 'skills-b'), sharedPrefix);
    await assertRefused(sandbox, checkout, join(sandbox.root, 'skills-a'), sharedPrefix, join(sharedPrefix, 'lib', 'node_modules', 'llm'));
  });
});

// SDLC-TEST-CASE: WI-0056-10000000_TC-SECOND-CHECKOUT
test('WI-0056-10000000_TC-SECOND-CHECKOUT a run from a second checkout is refused and everything still leads to the first', async () => {
  await withSandbox(async (sandbox) => {
    const first = await createCheckout(sandbox, 'checkout-a');
    const second = await createCheckout(sandbox, 'checkout-b');
    const skills = join(sandbox.root, 'skills');
    const prefix = join(sandbox.root, 'prefix');
    await assertSucceeded(sandbox, first, skills, prefix);

    await assertRefused(sandbox, second, skills, prefix, join(prefix, 'lib', 'node_modules', 'llm'));
    await assertInstalled(first, skills, prefix);
    assert.equal(await readlink(join(skills, 'llm', 'SKILL.md')), join(first, 'SKILL.md'));
    assert.equal(await readlink(join(skills, 'llm', 'schemas')), join(first, 'schemas'));
  });
});

// SDLC-TEST-CASE: WI-0056-10000000_TC-FOREIGN-COMMAND
test('WI-0056-10000000_TC-FOREIGN-COMMAND the installer refuses a command path that does not lead to this checkout', async () => {
  await withSandbox(async (sandbox) => {
    const checkout = await createCheckout(sandbox, 'checkout-a');
    const elsewhere = join(sandbox.root, 'elsewhere.js');
    await writeFile(elsewhere, 'unrelated\n');

    for (const kind of ['file', 'link'] as const) {
      const prefix = join(sandbox.root, `prefix-${kind}`);
      const command = join(prefix, 'bin', 'llm');
      await mkdir(dirname(command), { recursive: true });
      if (kind === 'file') await writeFile(command, 'mine\n');
      else await symlink(elsewhere, command);
      await assertRefused(sandbox, checkout, join(sandbox.root, `skills-${kind}`), prefix, command);
    }
  });
});

// SDLC-TEST-CASE: WI-0056-10000000_TC-FOREIGN-SKILL-PATH
test('WI-0056-10000000_TC-FOREIGN-SKILL-PATH the installer refuses a foreign path under the skills directory before npm link', async () => {
  await withSandbox(async (sandbox) => {
    const checkout = await createCheckout(sandbox, 'checkout-a');
    const elsewhere = join(sandbox.root, 'elsewhere');
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, 'SKILL.md'), 'unrelated\n');

    const setups: readonly { readonly name: string; readonly path: string; readonly occupy: (path: string) => Promise<void> }[] = [
      { name: 'skill-link', path: join('llm', 'SKILL.md'), occupy: (path) => symlink(join(elsewhere, 'SKILL.md'), path) },
      { name: 'schemas-link', path: join('llm', 'schemas'), occupy: (path) => symlink(elsewhere, path) },
      { name: 'llm-file', path: 'llm', occupy: (path) => writeFile(path, 'mine\n') },
      { name: 'skill-file', path: join('llm', 'SKILL.md'), occupy: (path) => writeFile(path, 'mine\n') },
      { name: 'schemas-directory', path: join('llm', 'schemas'), occupy: (path) => mkdir(path) },
    ];
    for (const setup of setups) {
      const skills = join(sandbox.root, `skills-${setup.name}`);
      const prefix = join(sandbox.root, `prefix-${setup.name}`);
      const foreign = join(skills, setup.path);
      await mkdir(dirname(foreign), { recursive: true });
      await setup.occupy(foreign);
      const before = await listing(skills);

      await assertRefused(sandbox, checkout, skills, prefix, foreign);
      assert.deepEqual(await listing(prefix), [], `${setup.name}: the prefix must stay empty`);
      assert.deepEqual(await listing(skills), before, `${setup.name}: the skills directory must be unchanged`);
    }
  });
});

// SDLC-TEST-CASE: WI-0056-10000000_TC-RERUN
test('WI-0056-10000000_TC-RERUN the installer installs into empty paths and reruns over its own links', async () => {
  await withSandbox(async (sandbox) => {
    const checkout = await createCheckout(sandbox, 'checkout-a');
    const skills = join(sandbox.root, 'skills');
    const prefix = join(sandbox.root, 'prefix');
    await assertSucceeded(sandbox, checkout, skills, prefix);
    await assertSucceeded(sandbox, checkout, skills, prefix);
  });
});

// SDLC-TEST-CASE: WI-0056-10000000_TC-DANGLING-LINK
test('WI-0056-10000000_TC-DANGLING-LINK the installer refuses links left dangling by a removed checkout', async () => {
  await withSandbox(async (sandbox) => {
    const removed = await createCheckout(sandbox, 'checkout-removed');
    const prefix = join(sandbox.root, 'prefix');
    await assertSucceeded(sandbox, removed, join(sandbox.root, 'skills-removed'), prefix);
    await rm(removed, { recursive: true, force: true });
    const checkout = await createCheckout(sandbox, 'checkout-a');
    const linkedPackage = join(prefix, 'lib', 'node_modules', 'llm');
    const command = join(prefix, 'bin', 'llm');

    await assertRefused(sandbox, checkout, join(sandbox.root, 'skills'), prefix, linkedPackage);
    await rm(linkedPackage);
    await assertRefused(sandbox, checkout, join(sandbox.root, 'skills'), prefix, command);
  });
});

// SDLC-TEST-CASE: WI-0056-10000000_TC-ALIAS-LINK
test('WI-0056-10000000_TC-ALIAS-LINK the installer accepts links that lead to this checkout by another path', async () => {
  await withSandbox(async (sandbox) => {
    const checkout = await createCheckout(sandbox, 'checkout-a');
    const skills = join(sandbox.root, 'skills');
    const prefix = join(sandbox.root, 'prefix');
    await assertSucceeded(sandbox, checkout, skills, prefix);

    const alias = join(sandbox.root, 'alias');
    await symlink(checkout, alias);
    for (const [link, source] of [
      [join(prefix, 'lib', 'node_modules', 'llm'), alias],
      [join(skills, 'llm', 'SKILL.md'), join(alias, 'SKILL.md')],
      [join(skills, 'llm', 'schemas'), join(alias, 'schemas')],
    ] as const) {
      await rm(link);
      await symlink(source, link);
    }
    await assertSucceeded(sandbox, checkout, skills, prefix);
  });
});
