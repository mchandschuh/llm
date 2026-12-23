#!/usr/bin/env node
// Install llm from a downloaded package file. It is published beside the package
// file on the GitHub Release and needs nothing but Node.js and npm: keep it in the
// same directory as mchandschuh-llm-<version>.tgz and run it. It imports only
// `node:` modules, because it runs where there is no checkout of llm.

import { spawnSync } from 'node:child_process';
import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_NAME = '@mchandschuh/llm';
const PACKAGE_FILE = /^mchandschuh-llm-.+\.tgz$/u;
const DEFAULT_PREFIX = join(homedir(), '.local');
const USAGE = `Usage: node install_llm.mjs [--prefix <directory>] [--help]

Install llm from the package file (mchandschuh-llm-<version>.tgz) that lies
beside this script. No registry and no network access are used.

  --prefix <directory>  Where to install. The command becomes <directory>/bin/llm.
                        Default: ~/.local
  --help                Print this help and exit.`;

class UsageError extends Error {}

function parseArguments(args) {
  let prefix = DEFAULT_PREFIX;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--help') return { help: true };
    if (argument !== '--prefix') throw new UsageError(`Unknown argument: ${argument}`);
    const value = args[index += 1];
    if (!value || value.startsWith('--')) throw new UsageError('--prefix needs a directory.');
    prefix = resolve(value);
  }
  return { prefix };
}

async function findPackageFile() {
  const directory = dirname(fileURLToPath(import.meta.url));
  const found = (await readdir(directory)).filter((name) => PACKAGE_FILE.test(name)).sort();
  if (found.length === 0) throw new Error(`No package file (mchandschuh-llm-<version>.tgz) lies beside this script in ${directory}.`);
  if (found.length > 1) throw new Error(`There is more than one package file in ${directory}: ${found.join(', ')}. Keep only the one to install.`);
  return join(directory, found[0]);
}

async function lstatIfPresent(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function packageNameIn(directory) {
  try {
    return JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')).name;
  } catch {
    return undefined;
  }
}

/**
 * Refuse, before anything is written, to take a place that holds something else. npm itself refuses a foreign
 * file at bin/llm but replaces a foreign package directory without a word, so both are checked here.
 */
async function assertFree(packageDirectory, command) {
  const refusal = (path) => new Error(`Refusing to overwrite ${path}: it is not part of ${PACKAGE_NAME}. Remove it, or install elsewhere with --prefix.`);
  if (await lstatIfPresent(packageDirectory) && await packageNameIn(packageDirectory) !== PACKAGE_NAME) throw refusal(packageDirectory);
  const commandInfo = await lstatIfPresent(command);
  if (!commandInfo) return;
  if (!commandInfo.isSymbolicLink() || !resolve(dirname(command), await readlink(command)).startsWith(`${packageDirectory}${sep}`)) throw refusal(command);
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }
  // npm lays a global installation out differently on Windows, so the checks below would look in the wrong place.
  if (process.platform === 'win32') throw new Error('This script installs on Linux and macOS only.');
  const packageFile = await findPackageFile();
  const command = join(options.prefix, 'bin', 'llm');
  await assertFree(join(options.prefix, 'lib', 'node_modules', ...PACKAGE_NAME.split('/')), command);

  const installed = spawnSync('npm', ['install', '--global', '--prefix', options.prefix, '--offline', '--no-audit', '--no-fund', packageFile], { stdio: 'inherit' });
  if (installed.error) throw new Error(`npm could not be started: ${installed.error.message}`);
  if (installed.status !== 0) throw new Error(`npm could not install ${packageFile} (exit code ${installed.status}).`);

  const check = spawnSync(command, ['--version'], { encoding: 'utf8' });
  if (check.status !== 0) throw new Error(`The installed ${command} does not run: ${check.error?.message ?? (check.stderr.trim() || `exit code ${check.status}`)}`);
  console.log(`Installed llm ${check.stdout.trim()}: ${command}`);
  const bin = dirname(command);
  if (!(process.env.PATH ?? '').split(delimiter).includes(bin)) console.log(`${bin} is not on your PATH; add it to run llm by name.`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'llm could not be installed.');
  if (error instanceof UsageError) console.error(USAGE);
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
