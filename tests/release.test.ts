// The packaging, publishing and installation of llm (WI-0065).
//
// One package file is built from a copy of the checkout and shared by the cases.
// Every process a case starts gets an environment of the case's own: a temporary
// HOME and TMPDIR, no `npm_config_*` variable (`npm test` sets them to the user's
// cache, prefix and npmrc), and a registry that cannot be reached. No case
// reaches the network, a package registry or GitHub.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, sep } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/[/\\]$/u, '');
const PACKAGE_NAME = '@mchandschuh/llm';
const REGISTRY = 'https://npm.pkg.github.com';
const UNREACHABLE_REGISTRY = 'http://127.0.0.1:9/';
/**
 * The versions the cases build are derived from the major version of package.json, so that none of them
 * equals it and every `X.Y.Z` can be released: the release workflow runs this file before it publishes.
 */
const SOURCE_MAJOR = Number((JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8')) as { version: string }).version.split('.')[0]);
/** A higher version, so that a build that ignores its `--version` is seen and installing it is an upgrade. */
const VERSION = `${SOURCE_MAJOR + 2}.8.7`;
/** The release tag of the publishing cases. */
const TAG = `${SOURCE_MAJOR + 1}.2.3`;
/** What a build of the package needs from the checkout; the installed dependencies are linked. */
const BUILD_INPUTS = ['package.json', 'package-lock.json', 'tsconfig.json', 'README.md', 'bin', 'src', 'schemas', 'requests', 'scripts', 'docs', 'samples', 'RELEASE.md', 'SKILL.md'];

interface Execution {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function run(command: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }): Promise<Execution> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => resolvePromise({ code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') }));
  });
}

async function succeed(command: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }): Promise<Execution> {
  const execution = await run(command, args, options);
  assert.equal(execution.code, 0, `${command} ${args.join(' ')} exited ${execution.code}: ${execution.stderr}${execution.stdout}`);
  return execution;
}

/** The PATH of the test process without the `node_modules/.bin` entries `npm test` adds for the checkout. */
function systemPath(): string {
  return (process.env.PATH ?? '').split(delimiter).filter((entry) => !entry.includes('node_modules')).join(delimiter);
}

let temporaryRoot: Promise<string> | undefined;

function temporary(): Promise<string> {
  temporaryRoot ??= mkdtemp(join(tmpdir(), 'llm-release-')).then((directory) => realpath(directory));
  return temporaryRoot;
}

after(async () => {
  if (temporaryRoot) await rm(await temporaryRoot, { recursive: true, force: true });
});

async function freshDirectory(label: string): Promise<string> {
  return mkdtemp(join(await temporary(), `${label}-`));
}

/** A new empty HOME and the environment that uses it. The HOME holds only the npmrc that names an unreachable registry. */
async function isolatedEnvironment(extra: NodeJS.ProcessEnv = {}): Promise<{ home: string; env: NodeJS.ProcessEnv }> {
  const home = await freshDirectory('home');
  const scratch = await freshDirectory('tmp');
  await writeFile(join(home, '.npmrc'), `registry=${UNREACHABLE_REGISTRY}\n`);
  return { home, env: { PATH: systemPath(), HOME: home, TMPDIR: scratch, ...extra } };
}

/** Every file and link below a directory with its content or target, so that two states can be compared. */
async function snapshot(directory: string, skip: (relative: string) => boolean = () => false): Promise<Record<string, string>> {
  const entries: Record<string, string> = {};
  const visit = async (relative: string): Promise<void> => {
    for (const name of (await readdir(join(directory, relative))).sort()) {
      const child = relative ? `${relative}/${name}` : name;
      if (skip(child)) continue;
      const path = join(directory, child);
      const info = await lstat(path);
      if (info.isSymbolicLink()) entries[child] = `link:${await readlink(path)}`;
      else if (info.isDirectory()) {
        entries[child] = 'directory';
        await visit(child);
      } else entries[child] = `file:${createHash('sha256').update(await readFile(path)).digest('hex')}`;
    }
  };
  await visit('');
  return entries;
}

/** The bytes of every file Git tracks in the checkout. */
async function trackedFiles(): Promise<Record<string, string>> {
  const { env } = await isolatedEnvironment();
  const listed = await succeed('git', ['ls-files', '-z'], { cwd: repositoryRoot, env });
  const hashes: Record<string, string> = {};
  for (const path of listed.stdout.split('\0').filter(Boolean)) {
    hashes[path] = existsSync(join(repositoryRoot, path)) ? createHash('sha256').update(await readFile(join(repositoryRoot, path))).digest('hex') : 'absent';
  }
  return hashes;
}

async function packageMembers(packageFile: string): Promise<string[]> {
  const { env } = await isolatedEnvironment();
  return (await succeed('tar', ['-tzf', packageFile], { cwd: dirname(packageFile), env })).stdout.split('\n').filter(Boolean);
}

async function packageManifest(packageFile: string): Promise<Record<string, unknown>> {
  const { env } = await isolatedEnvironment();
  return JSON.parse((await succeed('tar', ['-xzOf', packageFile, 'package/package.json'], { cwd: dirname(packageFile), env })).stdout) as Record<string, unknown>;
}

interface Built {
  /** A copy of the checkout that had no dist/ when it was built. */
  readonly copy: string;
  readonly before: Record<string, string>;
  /** The package file of `npm run package -- --version 9.8.7 --out <directory>`. */
  readonly packageFile: string;
  readonly outDirectory: string;
  /** The package file of `npm run package`, in the default directory. */
  readonly defaultPackageFile: string;
  readonly sourceVersion: string;
}

const skipInCopy = (relative: string): boolean => relative === 'node_modules' || relative === 'release';

let built: Promise<Built> | undefined;

async function build(): Promise<Built> {
  const copy = await freshDirectory('checkout');
  for (const input of BUILD_INPUTS) await cp(join(repositoryRoot, input), join(copy, input), { recursive: true });
  await symlink(await realpath(join(repositoryRoot, 'node_modules')), join(copy, 'node_modules'), 'dir');
  const before = await snapshot(copy, skipInCopy);
  const outDirectory = await freshDirectory('out');
  const { env } = await isolatedEnvironment();
  await succeed('npm', ['run', 'package', '--', '--version', VERSION, '--out', outDirectory], { cwd: copy, env });
  await succeed('npm', ['run', 'package'], { cwd: copy, env });
  const sourceVersion = (JSON.parse(await readFile(join(copy, 'package.json'), 'utf8')) as { version: string }).version;
  return {
    copy,
    before,
    outDirectory,
    sourceVersion,
    packageFile: join(outDirectory, `mchandschuh-llm-${VERSION}.tgz`),
    defaultPackageFile: join(copy, 'release', `mchandschuh-llm-${sourceVersion}.tgz`),
  };
}

function builtRelease(): Promise<Built> {
  built ??= build();
  return built;
}

/** A directory as a user has it after a download: the package file and the install script, and no checkout. */
async function download(packageFile: string): Promise<{ directory: string; installer: string }> {
  const directory = await freshDirectory('download');
  await copyFile(packageFile, join(directory, basename(packageFile)));
  await copyFile(join(repositoryRoot, 'scripts/install_llm.mjs'), join(directory, 'install_llm.mjs'));
  return { directory, installer: join(directory, 'install_llm.mjs') };
}

async function install(installer: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<Execution> {
  return run(process.execPath, [installer, ...args], { cwd: dirname(installer), env });
}

/** The real directory Node resolves a dependency to from a package directory. */
async function resolvedPackage(from: string, name: string): Promise<string> {
  for (let directory = from; ; directory = dirname(directory)) {
    const candidate = join(directory, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return realpath(candidate);
    assert.notEqual(dirname(directory), directory, `${name} does not resolve from ${from}`);
  }
}

/** A package file named like llm whose `llm` command does what the script says. */
async function fakeLlmPackage(script: string): Promise<string> {
  const source = await freshDirectory('fake-package');
  await writeFile(join(source, 'package.json'), JSON.stringify({ name: PACKAGE_NAME, version: '1.0.0', bin: { llm: './llm.js' } }));
  await writeFile(join(source, 'llm.js'), `#!/usr/bin/env node\n${script}\n`);
  const out = await freshDirectory('fake-out');
  const { env } = await isolatedEnvironment();
  await succeed('npm', ['pack', source, '--pack-destination', out, '--offline'], { cwd: out, env });
  return join(out, 'mchandschuh-llm-1.0.0.tgz');
}

// SDLC-TEST-CASE: WI-0065-10000000_TC-PACKAGE-FILE
test('WI-0065-10000000_TC-PACKAGE-FILE the build command writes one complete package file from the sources', async () => {
  const release = await builtRelease();

  assert.notEqual(release.sourceVersion, VERSION);
  assert.deepEqual(await readdir(release.outDirectory), [`mchandschuh-llm-${VERSION}.tgz`]);
  const manifest = await packageManifest(release.packageFile);
  assert.equal(manifest.name, PACKAGE_NAME);
  assert.equal(manifest.version, VERSION);
  assert.equal('private' in manifest, false);
  assert.equal('scripts' in manifest, false);
  assert.deepEqual(manifest.publishConfig, { registry: REGISTRY });

  const members = await packageMembers(release.packageFile);
  assert.deepEqual(members.filter((member) => !member.startsWith('package/') || member.split('/').includes('..')), []);
  for (const member of [
    'package/bin/cli.js',
    'package/dist/index.js',
    'package/dist/index.d.ts',
    'package/dist/testing.js',
    'package/schemas/request/v1/request.schema.json',
    'package/requests/summarize/summarize.prompt.md',
    'package/requests/summarize/summarize.parameters.schema.json',
    'package/node_modules/nodejs-common/dist/src/config/index.js',
    'package/node_modules/schema-validate/dist/index.js',
    'package/node_modules/yaml/package.json',
  ]) assert.ok(members.includes(member), `the package file holds ${member}`);
  assert.deepEqual(members.filter((member) => /^package\/(?:src|tests)\//u.test(member)), []);

  assert.deepEqual(await readdir(dirname(release.defaultPackageFile)), [basename(release.defaultPackageFile)]);
  assert.equal((await packageManifest(release.defaultPackageFile)).version, release.sourceVersion);

  assert.deepEqual(await snapshot(release.copy, skipInCopy), release.before, 'the build changes no file of the checkout and writes no dist/');
});

// SDLC-TEST-CASE: WI-0065-10000000_TC-RELEASE-INSTALL
test('WI-0065-10000000_TC-RELEASE-INSTALL the downloaded files install into an empty home and give a working llm', async () => {
  const tracked = await trackedFiles();
  const release = await builtRelease();
  const { directory, installer } = await download(release.packageFile);
  assert.deepEqual((await readdir(directory)).sort(), ['install_llm.mjs', `mchandschuh-llm-${VERSION}.tgz`]);
  const { home, env } = await isolatedEnvironment();

  const installed = await install(installer, [], env);
  assert.equal(installed.code, 0, installed.stderr);
  const command = join(home, '.local/bin/llm');
  assert.equal((await succeed(command, ['--version'], { cwd: home, env })).stdout.trim(), VERSION);

  const packageDirectory = join(home, '.local/lib/node_modules/@mchandschuh/llm');
  await mkdir(join(home, '.llm'));
  await writeFile(join(home, '.llm/config.json'), JSON.stringify({ requestsDirectory: join(packageDirectory, 'requests') }));
  const dryRun = await succeed(command, ['req', 'summarize', '--p-content', 'Inline text.', '--dry-run'], { cwd: home, env });
  const variant = JSON.parse(dryRun.stdout) as { schema: string; digest: string };
  assert.equal(variant.schema, 'https://schemas.handschuh.dev/llm/variant/v1');
  assert.match(variant.digest, /^[0-9a-f]{64}$/u);

  const cache = (await succeed('npm', ['config', 'get', 'cache'], { cwd: directory, env })).stdout.trim();
  assert.ok(cache.startsWith(`${home}${sep}`), `the npm cache ${cache} lies under the temporary HOME`);
  const local = `${join(home, '.local')}${sep}`;
  const schemaValidate = await resolvedPackage(packageDirectory, 'schema-validate');
  for (const dependency of [
    schemaValidate,
    await resolvedPackage(packageDirectory, 'nodejs-common'),
    await resolvedPackage(schemaValidate, 'ajv'),
    await resolvedPackage(schemaValidate, 'yaml'),
  ]) assert.ok(dependency.startsWith(local), `${dependency} lies inside ${local}`);

  assert.deepEqual(await trackedFiles(), tracked);
});

// SDLC-TEST-CASE: WI-0065-10000000_TC-LIBRARY-CONSUMER
test('WI-0065-10000000_TC-LIBRARY-CONSUMER a new project imports the library from the package file', async () => {
  const release = await builtRelease();
  const project = await freshDirectory('project');
  await writeFile(join(project, 'package.json'), JSON.stringify({ name: 'consumer', version: '1.0.0', private: true, type: 'module' }));
  const { home, env } = await isolatedEnvironment();
  await succeed('npm', ['install', '--offline', '--no-audit', '--no-fund', release.packageFile], { cwd: project, env });
  await writeFile(join(project, 'consume.js'), `
import { complete } from '${PACKAGE_NAME}';
import { createScriptedProvider } from '${PACKAGE_NAME}/testing';

const runStore = { async append() {}, async read() { return undefined; }, async *iterate() {} };
const provider = createScriptedProvider([{ content: 'scripted answer' }]);
const response = await complete({ schema: 'https://schemas.handschuh.dev/llm/request/v1', task: 'Say hello.' }, { provider, runStore });
console.log(JSON.stringify({ status: response.status, value: response.output?.value, entries: [import.meta.resolve('${PACKAGE_NAME}'), import.meta.resolve('${PACKAGE_NAME}/testing')] }));
`);

  const result = JSON.parse((await succeed(process.execPath, ['consume.js'], { cwd: project, env })).stdout) as { status: string; value: string; entries: string[] };
  assert.equal(result.status, 'success');
  assert.equal(result.value, 'scripted answer');

  const inside = `${project}${sep}`;
  const packageDirectory = await realpath(join(project, 'node_modules', PACKAGE_NAME));
  for (const path of [
    ...result.entries.map((entry) => fileURLToPath(entry)),
    packageDirectory,
    await resolvedPackage(packageDirectory, 'nodejs-common'),
    await resolvedPackage(packageDirectory, 'schema-validate'),
  ]) assert.ok(path.startsWith(inside), `${path} resolves inside the project`);
  const cache = (await succeed('npm', ['config', 'get', 'cache'], { cwd: project, env })).stdout.trim();
  assert.ok(cache.startsWith(`${home}${sep}`), `the npm cache ${cache} lies under the temporary HOME`);
});

// SDLC-TEST-CASE: WI-0065-10000000_TC-INSTALL-ARGUMENTS
test('WI-0065-10000000_TC-INSTALL-ARGUMENTS the install script takes a prefix, prints help and refuses wrong input', async () => {
  const release = await builtRelease();
  const { installer } = await download(release.packageFile);

  const prefixed = await isolatedEnvironment();
  const prefix = await freshDirectory('prefix');
  const installed = await install(installer, ['--prefix', prefix], prefixed.env);
  assert.equal(installed.code, 0, installed.stderr);
  assert.equal((await succeed(join(prefix, 'bin/llm'), ['--version'], { cwd: prefix, env: prefixed.env })).stdout.trim(), VERSION);
  assert.equal(existsSync(join(prefixed.home, '.local')), false);

  const help = await isolatedEnvironment();
  const helped = await install(installer, ['--help'], help.env);
  assert.equal(helped.code, 0, helped.stderr);
  assert.match(helped.stdout, /--prefix/u);
  assert.match(helped.stdout, /~\/\.local/u);
  assert.equal(existsSync(join(help.home, '.local')), false);

  const empty = await freshDirectory('download-without-package');
  await copyFile(join(repositoryRoot, 'scripts/install_llm.mjs'), join(empty, 'install_llm.mjs'));
  const crowded = await download(release.packageFile);
  await copyFile(release.defaultPackageFile, join(crowded.directory, basename(release.defaultPackageFile)));
  for (const { script, args, message } of [
    { script: installer, args: ['--force'], message: /--force/u },
    { script: installer, args: ['--prefix'], message: /--prefix/u },
    { script: join(empty, 'install_llm.mjs'), args: [], message: /package file/u },
    { script: crowded.installer, args: [], message: /more than one package file/iu },
  ]) {
    const { home, env } = await isolatedEnvironment();
    const refused = await install(script, args, env);
    assert.notEqual(refused.code, 0, `${args.join(' ')} is refused`);
    assert.match(refused.stderr, message);
    assert.equal(existsSync(join(home, '.local')), false);
  }

  // The script succeeds only when the installed llm runs.
  const broken = await download(await fakeLlmPackage('process.exit(3);'));
  const brokenEnvironment = await isolatedEnvironment();
  const failed = await install(broken.installer, [], brokenEnvironment.env);
  assert.notEqual(failed.code, 0);
  assert.match(failed.stderr, /does not run/u);
});

// SDLC-TEST-CASE: WI-0065-10000000_TC-INSTALL-REFUSES-FOREIGN
test('WI-0065-10000000_TC-INSTALL-REFUSES-FOREIGN the install script does not overwrite another program', async () => {
  const release = await builtRelease();
  const { installer } = await download(release.packageFile);
  const { env } = await isolatedEnvironment();

  const foreignCommand = await freshDirectory('foreign-command');
  await mkdir(join(foreignCommand, 'bin'));
  await writeFile(join(foreignCommand, 'bin/llm'), '#!/bin/sh\necho another program\n');
  await chmod(join(foreignCommand, 'bin/llm'), 0o755);

  // A link into another package, as a registration made under the old name `llm` leaves it.
  const foreignLink = await freshDirectory('foreign-link');
  await mkdir(join(foreignLink, 'lib/node_modules/llm/bin'), { recursive: true });
  await writeFile(join(foreignLink, 'lib/node_modules/llm/package.json'), JSON.stringify({ name: 'llm', version: '0.0.1' }));
  await writeFile(join(foreignLink, 'lib/node_modules/llm/bin/cli.js'), '');
  await mkdir(join(foreignLink, 'bin'));
  await symlink('../lib/node_modules/llm/bin/cli.js', join(foreignLink, 'bin/llm'));

  const foreignPackage = await freshDirectory('foreign-package');
  const packagePath = join(foreignPackage, 'lib/node_modules/@mchandschuh/llm');
  await mkdir(packagePath, { recursive: true });
  await writeFile(join(packagePath, 'package.json'), JSON.stringify({ name: 'something-else', version: '1.0.0' }));
  await writeFile(join(packagePath, 'data.txt'), 'another program\'s data\n');

  const unnamed = await freshDirectory('unnamed-directory');
  await mkdir(join(unnamed, 'lib/node_modules/@mchandschuh/llm'), { recursive: true });
  await writeFile(join(unnamed, 'lib/node_modules/@mchandschuh/llm/notes.txt'), 'kept\n');

  for (const [prefix, named] of [
    [foreignCommand, join(foreignCommand, 'bin/llm')],
    [foreignLink, join(foreignLink, 'bin/llm')],
    [foreignPackage, packagePath],
    [unnamed, join(unnamed, 'lib/node_modules/@mchandschuh/llm')],
  ] as const) {
    const before = await snapshot(prefix);
    const refused = await install(installer, ['--prefix', prefix], env);
    assert.notEqual(refused.code, 0, `${prefix} is refused`);
    assert.ok(refused.stderr.includes(named), `the message names ${named}: ${refused.stderr}`);
    assert.deepEqual(await snapshot(prefix), before);
  }
});

// SDLC-TEST-CASE: WI-0065-10000000_TC-INSTALL-RERUN
test('WI-0065-10000000_TC-INSTALL-RERUN the install script upgrades its own installation', async () => {
  const release = await builtRelease();
  const lower = await download(release.defaultPackageFile);
  const higher = await download(release.packageFile);
  const { env } = await isolatedEnvironment();
  const prefix = await freshDirectory('upgrade');
  const version = async (): Promise<string> => (await succeed(join(prefix, 'bin/llm'), ['--version'], { cwd: prefix, env })).stdout.trim();

  const first = await install(lower.installer, ['--prefix', prefix], env);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(await version(), release.sourceVersion);
  const second = await install(higher.installer, ['--prefix', prefix], env);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(await version(), VERSION);
});

// SDLC-TEST-CASE: WI-0065-10000000_TC-PACKAGE-NAME
test('WI-0065-10000000_TC-PACKAGE-NAME the new name is in the manifests and every import path, and nothing else of the API moves', async () => {
  const text = (path: string): Promise<string> => readFile(join(repositoryRoot, path), 'utf8');
  const manifest = JSON.parse(await text('package.json')) as { name: string; exports: unknown; bin: unknown };
  assert.equal(manifest.name, PACKAGE_NAME);
  const lock = JSON.parse(await text('package-lock.json')) as { name: string; packages: Record<string, { name?: string }> };
  assert.equal(lock.name, PACKAGE_NAME);
  assert.equal(lock.packages['']?.name, PACKAGE_NAME);
  assert.deepEqual(manifest.exports, {
    '.': { types: './dist/index.d.ts', import: './dist/index.js' },
    './testing': { types: './dist/testing.d.ts', import: './dist/testing.js' },
  });
  assert.deepEqual(manifest.bin, { llm: './bin/cli.js' });

  const { env } = await isolatedEnvironment();
  await succeed(process.execPath, ['--input-type=module', '-e', `await import('${PACKAGE_NAME}'); await import('${PACKAGE_NAME}/testing');`], { cwd: repositoryRoot, env });

  const readme = await text('README.md');
  for (const [name, document] of [['README.md', readme], ['SKILL.md', await text('SKILL.md')]] as const) {
    assert.deepEqual(document.match(/(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)['"]llm(?:\/[\w-]+)?['"]/gu), null, `${name} imports by the old name`);
    assert.deepEqual(document.match(/(?<![\w@./-])llm\/testing\b/gu), null, `${name} names the testing path without the scope`);
  }
  const start = readme.indexOf('\n## Agent skill installation\n');
  assert.notEqual(start, -1);
  const section = readme.slice(start, readme.indexOf('\n## ', start + 1)).replace(/\s+/gu, ' ');
  assert.match(section, /registered with npm under the old name `llm`/u);
  assert.match(section, /npm uninstall --global --prefix "\$HOME\/\.local" llm\b/u);
  assert.ok(section.includes('`<prefix>/lib/node_modules/@mchandschuh/llm`'), 'the section names the package path the installer guards');
});

interface Call {
  readonly tool: 'gh' | 'npm';
  readonly args: readonly string[];
  readonly files: readonly string[];
}

/**
 * Stand-ins for `gh` and `npm` first on PATH. Each records its publishing calls and keeps the files they are
 * given; every other npm command, the ones of the build included, goes to the real npm.
 */
async function standIns(failures: { gh?: number; npm?: number } = {}): Promise<{ env: NodeJS.ProcessEnv; calls: () => Promise<Call[]>; kept: string }> {
  const bin = await freshDirectory('stand-ins');
  const kept = await freshDirectory('kept');
  const log = join(kept, 'calls.jsonl');
  const realNpm = systemPath().split(delimiter).map((entry) => join(entry, 'npm')).find((candidate) => existsSync(candidate));
  assert.ok(realNpm, 'npm is on PATH');
  const record = (tool: string): string => `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const files = args.filter((arg) => !arg.startsWith('-') && fs.existsSync(arg) && fs.statSync(arg).isFile());
for (const file of files) fs.copyFileSync(file, path.join(${JSON.stringify(kept)}, '${tool}-' + path.basename(file)));
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ tool: '${tool}', args, files }) + '\\n');
process.exit(Number(process.env.STAND_IN_${tool.toUpperCase()}_STATUS || 0));
`;
  await writeFile(join(bin, 'gh'), `#!/usr/bin/env node\n${record('gh')}`);
  await writeFile(join(bin, 'npm'), `#!/usr/bin/env node
if (!process.argv.includes('publish')) {
  const result = require('node:child_process').spawnSync(${JSON.stringify(realNpm)}, process.argv.slice(2), { stdio: 'inherit' });
  process.exit(result.status === null ? 1 : result.status);
}
${record('npm')}`);
  await chmod(join(bin, 'gh'), 0o755);
  await chmod(join(bin, 'npm'), 0o755);
  const { env } = await isolatedEnvironment({
    ...(failures.gh === undefined ? {} : { STAND_IN_GH_STATUS: String(failures.gh) }),
    ...(failures.npm === undefined ? {} : { STAND_IN_NPM_STATUS: String(failures.npm) }),
  });
  return {
    env: { ...env, PATH: `${bin}${delimiter}${env.PATH}` },
    kept,
    calls: async () => (existsSync(log) ? (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Call) : []),
  };
}

async function publish(release: Built, args: readonly string[], env: NodeJS.ProcessEnv): Promise<Execution> {
  return run(process.execPath, [join(release.copy, 'scripts/publish_release.mjs'), ...args], { cwd: release.copy, env });
}

// SDLC-TEST-CASE: WI-0065-10000000_TC-PUBLISH
test('WI-0065-10000000_TC-PUBLISH a version tag publishes the release assets and the package', async () => {
  const release = await builtRelease();
  assert.notEqual(release.sourceVersion, TAG);
  const tools = await standIns();

  const published = await publish(release, [TAG], tools.env);
  assert.equal(published.code, 0, published.stderr);

  const calls = await tools.calls();
  assert.deepEqual(calls.map((call) => call.tool), ['gh', 'npm']);
  const [releaseCall, publishCall] = calls as [Call, Call];
  assert.deepEqual(releaseCall.args.slice(0, 3), ['release', 'create', TAG]);
  assert.ok(releaseCall.args.includes('--verify-tag'), 'gh is told to fail for a tag that is not on the remote');
  assert.deepEqual(releaseCall.files.map((file) => basename(file)).sort(), ['install_llm.mjs', `mchandschuh-llm-${TAG}.tgz`]);
  assert.equal(publishCall.args[0], 'publish');
  assert.ok(publishCall.args.includes(`--registry=${REGISTRY}`), publishCall.args.join(' '));
  assert.deepEqual(publishCall.files, releaseCall.files.filter((file) => file.endsWith('.tgz')), 'the published file is the release asset');
  const manifest = await packageManifest(join(tools.kept, `npm-mchandschuh-llm-${TAG}.tgz`));
  assert.equal(manifest.version, TAG);
  assert.deepEqual(manifest.publishConfig, { registry: REGISTRY });
  assert.deepEqual(await snapshot(release.copy, skipInCopy), release.before);
});

// SDLC-TEST-CASE: WI-0065-10000000_TC-PUBLISH-REFUSES
test('WI-0065-10000000_TC-PUBLISH-REFUSES a wrong tag publishes nothing and a failed publish is reported', async () => {
  const release = await builtRelease();
  for (const args of [[], ['v0.7.0'], ['0.7']]) {
    const tools = await standIns();
    const refused = await publish(release, args, tools.env);
    assert.notEqual(refused.code, 0, `${args.join(' ')} is refused`);
    assert.match(refused.stderr, /X\.Y\.Z/u);
    assert.deepEqual(await tools.calls(), []);
  }

  const failingRelease = await standIns({ gh: 1 });
  assert.notEqual((await publish(release, [TAG], failingRelease.env)).code, 0);
  assert.deepEqual((await failingRelease.calls()).map((call) => call.tool), ['gh'], 'nothing is published after a failed release');

  const failingPublish = await standIns({ npm: 1 });
  assert.notEqual((await publish(release, [TAG], failingPublish.env)).code, 0);
  assert.deepEqual((await failingPublish.calls()).map((call) => call.tool), ['gh', 'npm']);
});

// SDLC-TEST-CASE: WI-0065-10000000_TC-RELEASE-DOCUMENT
test('WI-0065-10000000_TC-RELEASE-DOCUMENT the release document covers releasing and installing', async () => {
  const readme = await readFile(join(repositoryRoot, 'README.md'), 'utf8');
  assert.match(readme, /\]\(RELEASE\.md\)/u);
  const document = (await readFile(join(repositoryRoot, 'RELEASE.md'), 'utf8')).replace(/\s+/gu, ' ');
  for (const subject of [
    /`X\.Y\.Z`/u,
    /`nodejs-common`/u,
    /`json-schema-authoring`/u,
    /pushed/u,
    /install_llm\.mjs/u,
    /--prefix/u,
    /--help/u,
    /https:\/\/npm\.pkg\.github\.com/u,
    /@mchandschuh:registry=/u,
    /personal access token/u,
    /read:packages/u,
    /requestsDirectory/u,
    /private repository/iu,
    /gh release download/u,
    /SIBLING_REPOSITORIES_TOKEN/u,
  ]) assert.match(document, subject);

  const start = readme.indexOf('\n## Library API\n');
  assert.notEqual(start, -1);
  const api = readme.slice(start, readme.indexOf('\n## ', start + 1)).replace(/\s+/gu, ' ');
  assert.doesNotMatch(api, /not yet installable outside sibling checkouts/u);
  const library = (await readFile(join(repositoryRoot, 'docs/library.md'), 'utf8')).replace(/\s+/gu, ' ');
  assert.match(library, /whether sdlc uses the library or only the CLI is undecided/u);
  assert.doesNotMatch(library, /not yet installable outside sibling checkouts/u);
});
