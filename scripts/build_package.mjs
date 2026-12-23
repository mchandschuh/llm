#!/usr/bin/env node
// Build one self-contained package file of llm (`npm run package`).
//
// `npm pack` on the checkout cannot do this: nodejs-common and schema-validate are
// `file:` links to sibling checkouts, so their files and their own dependencies are
// not inside llm's node_modules. The package is therefore packed from a temporary
// staging directory that holds llm, built from the sources, and real copies of the
// whole run-time dependency closure, listed as bundled dependencies. The build
// needs no package registry and writes nothing in the checkout except the output
// directory. scripts/publish_release.mjs and a later release automation call it.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REGISTRY = 'https://npm.pkg.github.com';
const REPOSITORY_URL = 'git+https://github.com/mchandschuh/llm.git';
const VERSION_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const USAGE = `Usage: npm run package -- [--version <X.Y.Z>] [--out <directory>]

  --version <X.Y.Z>   Version of the package file. Default: the version in package.json.
  --out <directory>   Directory that receives the package file. Default: release/ in the checkout.
  --help              Print this help.`;

function parseArguments(args) {
  const options = { version: undefined, out: join(repositoryRoot, 'release') };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--help') return { help: true };
    if (argument !== '--version' && argument !== '--out') throw new Error(`Unknown argument: ${argument}\n${USAGE}`);
    const value = args[index += 1];
    if (!value || value.startsWith('--')) throw new Error(`${argument} needs a value.\n${USAGE}`);
    if (argument === '--version') options.version = value;
    else options.out = resolve(value);
  }
  if (options.version !== undefined && !VERSION_PATTERN.test(options.version)) throw new Error(`Not a version of the form X.Y.Z: ${options.version}`);
  return options;
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed with exit code ${result.status}:\n${result.stdout}${result.stderr}`);
  return result.stdout;
}

async function readManifest(directory) {
  return JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
}

/** The real directory of a dependency as Node resolves it from a package directory, or undefined. */
async function findPackage(from, name) {
  for (let directory = from; ; directory = dirname(directory)) {
    const candidate = join(directory, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return realpath(candidate);
    if (dirname(directory) === directory) return undefined;
  }
}

/**
 * Copy what a dependency publishes. A package installed from a registry holds exactly that already. A linked
 * checkout also holds sources and tests, so npm says which of its files belong to the package.
 */
async function copyPackage(source, target) {
  if (source.split(sep).includes('node_modules')) {
    await cp(source, target, { recursive: true, filter: (path) => path === source || !path.slice(source.length).split(sep).includes('node_modules') });
    return;
  }
  const report = JSON.parse(run('npm', ['pack', source, '--dry-run', '--json', '--ignore-scripts', '--offline'], dirname(source)));
  const [{ files }] = Array.isArray(report) ? report : Object.values(report);
  for (const { path } of files) {
    await mkdir(dirname(join(target, path)), { recursive: true });
    await cp(join(source, path), join(target, path));
  }
}

/** A linked checkout that was not built has no entry file; a package made from it would not work. */
function assertBuilt(manifest, target) {
  const root = manifest.exports?.['.'];
  const entry = (typeof root === 'string' ? root : root?.import) ?? manifest.main;
  if (typeof entry === 'string' && !existsSync(join(target, entry))) {
    throw new Error(`The dependency ${manifest.name} has no ${entry}; build its checkout first.`);
  }
}

/**
 * Copy the run-time dependency closure into `<stage>/node_modules`. A dependency is placed at the top unless
 * another version of the same name already holds that place; then it goes below the package that needs it.
 */
async function copyDependencies(stage, rootManifest) {
  const placed = new Map();
  const queue = Object.keys(rootManifest.dependencies ?? {}).map((name) => ({ name, from: repositoryRoot, dependent: stage }));
  for (let next = 0; next < queue.length; next += 1) {
    const { name, from, dependent, optional } = queue[next];
    const source = await findPackage(from, name);
    if (!source) {
      if (optional) continue;
      throw new Error(`The dependency ${name} is not installed; run npm ci here and build the sibling checkouts first.`);
    }
    const manifest = await readManifest(source);
    let existing;
    for (let directory = dependent; existing === undefined; directory = dirname(directory)) {
      existing = placed.get(join(directory, 'node_modules', name));
      if (directory === stage) break;
    }
    if (existing === manifest.version) continue;
    const target = join(existing === undefined ? stage : dependent, 'node_modules', name);
    placed.set(target, manifest.version);
    await copyPackage(source, target);
    assertBuilt(manifest, target);
    const needs = (dependencies, isOptional) => {
      for (const dependency of Object.keys(dependencies ?? {})) queue.push({ name: dependency, from: source, dependent: target, optional: isOptional });
    };
    needs(manifest.dependencies, false);
    needs(manifest.optionalDependencies, true);
    needs(Object.fromEntries(Object.entries(manifest.peerDependencies ?? {}).filter(([peer]) => !manifest.peerDependenciesMeta?.[peer]?.optional)), false);
  }
  return placed;
}

async function stagePackage(stage, version) {
  const manifest = await readManifest(repositoryRoot);
  const compiler = createRequire(join(repositoryRoot, 'package.json')).resolve('typescript/bin/tsc');
  // Compiled straight into the staging directory, from the sources: a stale or missing dist/ of the checkout plays
  // no part. Source maps are left out because the package holds no sources.
  run(process.execPath, [compiler, '-p', join(repositoryRoot, 'tsconfig.json'), '--outDir', join(stage, 'dist'), '--sourceMap', 'false', '--declarationMap', 'false'], repositoryRoot);
  for (const entry of [...manifest.files.filter((file) => file !== 'dist/'), 'README.md']) {
    await cp(join(repositoryRoot, entry), join(stage, entry), { recursive: true });
  }
  const placed = await copyDependencies(stage, manifest);
  const top = join(stage, 'node_modules') + sep;
  const dependencies = {};
  for (const [path, dependencyVersion] of placed) {
    if (!path.startsWith(top) || path.slice(top.length).split(sep).includes('node_modules')) continue;
    const name = path.slice(top.length).split(sep).join('/');
    if (Object.hasOwn(manifest.dependencies, name)) dependencies[name] = dependencyVersion;
  }
  const staged = {
    name: manifest.name,
    version,
    description: manifest.description,
    type: manifest.type,
    engines: manifest.engines,
    bin: manifest.bin,
    exports: manifest.exports,
    files: manifest.files,
    license: manifest.license,
    repository: { type: 'git', url: REPOSITORY_URL },
    publishConfig: { registry: REGISTRY },
    dependencies,
    bundleDependencies: Object.keys(dependencies),
  };
  await writeFile(join(stage, 'package.json'), `${JSON.stringify(staged, null, 2)}\n`);
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const version = options.version ?? (await readManifest(repositoryRoot)).version;
  const stage = await realpath(await mkdtemp(join(tmpdir(), 'llm-package-')));
  try {
    await stagePackage(stage, version);
    await mkdir(options.out, { recursive: true });
    const report = JSON.parse(run('npm', ['pack', stage, '--pack-destination', options.out, '--json', '--ignore-scripts', '--offline'], stage));
    const [{ filename }] = Array.isArray(report) ? report : Object.values(report);
    console.log(join(options.out, filename.replace(/^@/u, '').replace('/', '-')));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'The package file could not be built.');
  process.exitCode = 1;
}
