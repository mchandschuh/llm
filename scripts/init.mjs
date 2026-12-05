#!/usr/bin/env node
// SDLC-REPOSITORY-INIT-SCRIPT v1: written and refreshed by `sdlc bind`; do not edit it, a bind replaces it.

// The init script of this repository, committed by `sdlc bind` (and `install.mjs --bind`). It holds no sdlc code and uses
// Node.js built-in modules only. Evaluate it in a terminal of a clone, in a POSIX shell: it makes sure the sdlc bundle the
// binding pins is installed (building or downloading it only when it is not, after a one-time trust decision and with the
// content hash compared with the pin before the atomic install), sets the clone up with the installer of that bundle, and
// prints on standard output only the shell code that puts `sdlc` on the PATH of that shell. Everything else goes to standard
// error. Run it with --help for the options.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createGunzip } from 'node:zlib';

const BINDING_FILE = '.sdlc/binding.json';
const BINDING_SCHEMA = 'https://schemas.handschuh.dev/sdlc/binding/v1';
const TRUSTED_SOURCES_FILE = 'trusted-sources.json';
const TRUSTED_SOURCES_SCHEMA = 'https://schemas.handschuh.dev/sdlc/trusted-sources/v1';

const URL_HOST = '[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?';
/** The URL forms sdlc-binding/v1 allows: an archive is https; a source is https, ssh://git@ or git@host:path; no user part, no query string. */
const ARCHIVE_URL = new RegExp(`^https://${URL_HOST}(?::[0-9]+)?/[^\\s?#]+$`, 'u');
const SOURCE_URL = [ARCHIVE_URL, new RegExp(`^ssh://git@${URL_HOST}(?::[0-9]+)?/[^\\s?#]+$`, 'u'), new RegExp(`^git@${URL_HOST}:[^\\s?#]+$`, 'u')];

const EXIT = {
  OTHER: 1,
  BINDING: 2,
  OFFLINE: 10,
  AUTHENTICATION: 11,
  COMMIT: 12,
  INTEGRITY: 13,
  BUILD: 14,
  UNTRUSTED: 15,
  NODE: 16,
};

const USAGE = `Usage: eval "$(node scripts/init.mjs [options])"

The init script of this repository. Evaluate it in a terminal, in a POSIX shell (sh, bash, zsh), in a directory of the
repository: it reads ${BINDING_FILE}, which pins the sdlc bundle the repository is bound to, makes sure that bundle is
installed, sets this clone up, and ends with \`sdlc\` on the PATH of that shell, running the bound bundle. It writes no shell
startup file and no link.

When <home>/<id> is already installed with the pinned hash it does nothing to the bundle (it uses no network, builds
nothing and changes no file of the bundle). Otherwise it obtains sdlc from the first of these that applies:
  1. --sdlc <path>   an sdlc checkout that contains the pinned commit. It is never written: when it is at the pinned
                     commit it is built in place, and when it is at another commit the pinned commit is built from a
                     temporary clone of it, with no network;
  2. the first archive the binding lists, a download whose sha256 must equal the pinned one, a copy of the bundle;
  3. a git clone of the source URL of the binding, with your own git and ssh credentials, checked out at the pinned commit.
A checkout is built into a temporary directory with its own scripts/build-bundle.mjs. The content hash of the built or
extracted bundle is compared with the pin, and the bundle is installed atomically only when they are equal. Then the
installer of the installed bundle sets the clone up: the shim in <home>/bin, the registry entry, the Git hooks and the
.claude/.scratch/ line in info/exclude. The script commits nothing and removes its temporary directory on success, on
failure and on SIGINT, SIGTERM and SIGHUP.

Standard output holds only the shell code that makes <home>/bin the first entry of PATH, once, the code the bound bundle's
scripts/init.mjs prints for this repository; every message goes to standard error. When the script cannot finish it prints
nothing on standard output and one line on standard error that names the cause and the fix, so evaluating its output
leaves PATH as it was. <home> is SDLC_HOME when that is set and not empty, otherwise ~/.sdlc.

Before it fetches from a network source (an archive URL or the source URL) the URL needs a one-time trust decision: it is
listed in <home>/${TRUSTED_SOURCES_FILE}, or --yes trusts it, or you answer y or yes when the script asks on standard
error. A URL trusted by --yes or an answer is added to the list once the bundle is installed. --sdlc needs no decision.

Options:
  --sdlc <path>   Obtain sdlc from the sdlc checkout at <path>, which must contain the pinned commit.
  --offline       Use no network. Without an installed bundle the script exits 10 unless --sdlc is given.
  --ci            Never prompt: a source that is not trusted exits 15.
  --yes           Trust the network source without asking.
  --print-id      Print the bundle id the binding pins and exit 0, registering, fetching, building and writing nothing.
  -h, --help      Print this help and exit 0.

Every failure is one line on standard error and one of these exit codes:
  0   done, or the help, or the id
  1   any other failure
  2   .sdlc/binding.json is missing, is not valid JSON, or lacks or malforms a value the script needs
  10  the bundle is not installed and --offline forbids fetching it
  11  authentication failed (git, or HTTP 401 or 403 for the archive)
  12  the checkout or clone does not contain the pinned commit
  13  the archive sha256, the bundle hash or the bundle integrity does not match the pin
  14  building the bundle failed
  15  the source is not trusted
  16  the running Node.js does not satisfy the range the binding names`;

class ExitError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function fail(code, message) {
  throw new ExitError(code, message);
}

function oneLine(text) {
  return String(text).replace(/\s+/gu, ' ').trim();
}

function lastLine(text) {
  return oneLine(String(text).trim().split('\n').filter(Boolean).slice(-1)[0] ?? '');
}

const state = { temporary: undefined, child: undefined, controller: undefined };

function cleanup() {
  if (state.temporary === undefined) return;
  const directory = state.temporary;
  state.temporary = undefined;
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch {
    // Nothing more can be done about a directory that cannot be removed.
  }
}

process.on('exit', cleanup);

async function interrupt(signal, code) {
  state.controller?.abort();
  const child = state.child;
  if (child !== undefined && child.exitCode === null && child.signalCode === null) {
    const closed = new Promise((done) => child.once('close', done));
    child.kill(signal);
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    await closed;
    clearTimeout(timer);
  }
  cleanup();
  process.stderr.write(`sdlc: interrupted by ${signal}; nothing was installed and the temporary directory was removed.\n`);
  process.exit(code);
}

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) process.on(signal, () => { void interrupt(signal, code); });

function parseArguments(argv) {
  const options = { help: false, offline: false, ci: false, yes: false, printId: false, sdlc: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '-h' || argument === '--help') options.help = true;
    else if (argument === '--offline') options.offline = true;
    else if (argument === '--ci') options.ci = true;
    else if (argument === '--yes') options.yes = true;
    else if (argument === '--print-id') options.printId = true;
    else if (argument === '--sdlc' || argument.startsWith('--sdlc=')) {
      const value = argument === '--sdlc' ? argv[index + 1] : argument.slice('--sdlc='.length);
      if (value === undefined || value === '' || (argument === '--sdlc' && value.startsWith('-'))) fail(EXIT.OTHER, '--sdlc requires the path of an sdlc checkout.');
      if (argument === '--sdlc') index += 1;
      options.sdlc = resolve(value);
    } else if (argument.startsWith('-')) fail(EXIT.OTHER, `unknown option ${JSON.stringify(argument)}; run with --help for the options.`);
    else fail(EXIT.OTHER, `unexpected argument ${JSON.stringify(argument)}; this script takes options only (run with --help).`);
  }
  return options;
}

function repositoryRoot() {
  const result = spawnSync('git', ['-C', dirname(fileURLToPath(import.meta.url)), 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (result.error || result.status !== 0 || result.stdout.trim() === '') fail(EXIT.OTHER, 'this script is not inside a Git repository, so it cannot find .sdlc/binding.json.');
  return result.stdout.trim();
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Whether `version` satisfies `range`: comparators >=, >, <=, <, =, ^ and ~ with partial versions, joined by spaces (and) and || (or); undefined when the range cannot be read. */
function satisfies(version, range) {
  const numbers = (text) => text.replace(/^v/u, '').split('-')[0].split('.').map((part) => Number.parseInt(part, 10));
  const actual = numbers(version);
  const compare = (left, right) => {
    for (let index = 0; index < 3; index += 1) {
      const difference = (left[index] ?? 0) - (right[index] ?? 0);
      if (difference !== 0) return difference;
    }
    return 0;
  };
  const comparator = (text) => {
    const match = /^(>=|<=|>|<|=|\^|~)?\s*v?([0-9]+|[xX*])(?:\.([0-9]+|[xX*]))?(?:\.([0-9]+|[xX*]))?(?:-[0-9A-Za-z.-]+)?$/u.exec(text);
    if (match === null) return undefined;
    const parts = [match[2], match[3], match[4]].map((part) => (part === undefined || /^[xX*]$/u.test(part) ? undefined : Number.parseInt(part, 10)));
    const known = parts.filter((part) => part !== undefined).length;
    const base = parts.map((part) => part ?? 0);
    if (known === 0) return true;
    const upper = known === 1 ? [base[0] + 1, 0, 0] : known === 2 ? [base[0], base[1] + 1, 0] : [base[0], base[1], base[2] + 1];
    switch (match[1] ?? '=') {
      case '>=': return compare(actual, base) >= 0;
      case '>': return known === 3 ? compare(actual, base) > 0 : compare(actual, upper) >= 0;
      case '<=': return known === 3 ? compare(actual, base) <= 0 : compare(actual, upper) < 0;
      case '<': return compare(actual, base) < 0;
      case '~': return compare(actual, base) >= 0 && compare(actual, known === 1 ? [base[0] + 1, 0, 0] : [base[0], base[1] + 1, 0]) < 0;
      case '^': return compare(actual, base) >= 0 && compare(actual, base[0] > 0 || known === 1 ? [base[0] + 1, 0, 0] : base[1] > 0 || known === 2 ? [0, base[1] + 1, 0] : [0, 0, base[2] + 1]) < 0;
      default: return compare(actual, base) >= 0 && compare(actual, upper) < 0;
    }
  };
  let any = false;
  for (const alternative of range.split('||')) {
    let all = true;
    const words = alternative.trim().replace(/(>=|<=|>|<|=|\^|~)\s+/gu, '$1').split(/\s+/u).filter(Boolean);
    if (words.length === 0) return undefined;
    for (const word of words) {
      const result = comparator(word);
      if (result === undefined) return undefined;
      if (!result) all = false;
    }
    if (all) any = true;
  }
  return any;
}

/** The values of the binding the script needs. Every problem is a thrown line that names the file. */
function readBinding(root) {
  const path = join(root, BINDING_FILE);
  const problem = (text) => fail(EXIT.BINDING, `${BINDING_FILE}: ${text}; the script cannot go on. Restore the file with git, or ask the owner of the repository to bind it again (sdlc bind <id>).`);
  if (!existsSync(path)) problem(`the file does not exist in ${root}`);
  let value;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    problem('it is not valid JSON');
  }
  if (!isObject(value) || value.schema !== BINDING_SCHEMA) problem(`it is not a binding (schema ${BINDING_SCHEMA})`);
  if (typeof value.repositoryId !== 'string' || !/^[0-9a-f]{32}$/u.test(value.repositoryId)) problem('repositoryId is not 32 lowercase hex characters');
  const sdlc = value.sdlc;
  if (!isObject(sdlc)) problem('sdlc is not an object');
  if (typeof sdlc.hash !== 'string' || !/^[0-9a-f]{64}$/u.test(sdlc.hash)) problem('sdlc.hash is not 64 lowercase hex characters');
  if (typeof sdlc.version !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u.test(sdlc.version)) problem('sdlc.version is not a semantic version');
  if (sdlc.id !== `${sdlc.version}-${sdlc.hash.slice(0, 12)}`) problem('sdlc.id is not <sdlc.version>-<first 12 characters of sdlc.hash>');
  if (!isObject(sdlc.source) || typeof sdlc.source.commit !== 'string' || !/^[0-9a-f]{40}$/u.test(sdlc.source.commit)) problem('sdlc.source.commit is not a 40 character Git commit');
  if (sdlc.source.url !== undefined && (typeof sdlc.source.url !== 'string' || !SOURCE_URL.some((pattern) => pattern.test(sdlc.source.url)))) problem('sdlc.source.url is not an https, ssh://git@ or git@host:path URL without a query string');
  const archives = sdlc.archives ?? [];
  if (!Array.isArray(archives) || !archives.every((entry) => isObject(entry) && typeof entry.url === 'string' && ARCHIVE_URL.test(entry.url) && typeof entry.sha256 === 'string' && /^[0-9a-f]{64}$/u.test(entry.sha256))) {
    problem('sdlc.archives is not a list of { url, sha256 } with an https URL and a 64 character sha256');
  }
  if (typeof sdlc.node !== 'string' || sdlc.node.trim() === '' || satisfies(process.versions.node, sdlc.node) === undefined) problem('sdlc.node is not a Node.js version range this script can read');
  return { repositoryId: value.repositoryId, id: sdlc.id, hash: sdlc.hash, commit: sdlc.source.commit, url: sdlc.source.url, archives, node: sdlc.node };
}

function sdlcHome() {
  const configured = process.env.SDLC_HOME;
  if (configured !== undefined && configured !== '') return resolve(configured);
  let home;
  try {
    home = homedir();
  } catch {
    home = '';
  }
  if (home === '') fail(EXIT.OTHER, 'HOME is not set, so the sdlc home ~/.sdlc cannot be found (set SDLC_HOME).');
  return join(home, '.sdlc');
}

function readManifest(directory) {
  try {
    const manifest = JSON.parse(readFileSync(join(directory, 'bundle.json'), 'utf8'));
    return isObject(manifest) ? manifest : undefined;
  } catch {
    return undefined;
  }
}

/** Run a child process without blocking, so that a signal is handled while it runs. */
function runChild(command, args, options = {}) {
  return new Promise((done) => {
    const child = spawn(command, args, { cwd: options.cwd, env: { ...process.env, ...options.env }, stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    state.child = child;
    if (options.input !== undefined) {
      child.stdin.on('error', () => undefined);
      options.input.on('error', () => child.stdin.destroy());
      options.input.pipe(child.stdin);
    }
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout = (stdout + chunk).slice(-1_000_000); });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-1_000_000); });
    child.on('error', (error) => {
      state.child = undefined;
      done({ code: null, stdout, stderr: `${stderr}${error.message}` });
    });
    child.on('close', (code) => {
      state.child = undefined;
      done({ code, stdout, stderr });
    });
  });
}

function readAllowList(home) {
  const path = join(home, TRUSTED_SOURCES_FILE);
  if (!existsSync(path)) return [];
  let value;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    fail(EXIT.OTHER, `${path} is not valid JSON; fix or remove it and run the script again.`);
  }
  if (!isObject(value) || value.schema !== TRUSTED_SOURCES_SCHEMA || !Array.isArray(value.urls) || !value.urls.every((url) => typeof url === 'string') || Object.keys(value).some((key) => key !== 'schema' && key !== 'urls')) {
    fail(EXIT.OTHER, `${path} is not a ${TRUSTED_SOURCES_SCHEMA} document; fix or remove it and run the script again.`);
  }
  return value.urls;
}

function addToAllowList(home, url) {
  const urls = readAllowList(home);
  if (urls.includes(url)) return;
  mkdirSync(home, { recursive: true });
  const path = join(home, TRUSTED_SOURCES_FILE);
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ schema: TRUSTED_SOURCES_SCHEMA, urls: [...urls, url] }, null, 2)}\n`, 'utf8');
  renameSync(temporary, path);
}

/** Read one answer line from standard input; no input at all is an empty answer. */
async function readAnswer() {
  const lines = createInterface({ input: process.stdin });
  try {
    for await (const line of lines) return line;
    return '';
  } finally {
    lines.close();
  }
}

/** The one-time trust decision for a network source: how it was trusted, or exit 15. */
async function decideTrust(url, options, home) {
  if (readAllowList(home).includes(url)) return 'list';
  if (options.yes) return 'yes';
  const hint = `add it to ${join(home, TRUSTED_SOURCES_FILE)}, or run the script with --yes after you have checked it`;
  if (options.ci) fail(EXIT.UNTRUSTED, `the source ${url} is not trusted and --ci never asks; ${hint}.`);
  process.stderr.write(`sdlc: this repository pins sdlc, which is to be fetched from ${url}\nTrust this source and fetch it? [y/N] `);
  const answer = (await readAnswer()).trim().toLowerCase();
  process.stderr.write('\n');
  if (answer !== 'y' && answer !== 'yes') fail(EXIT.UNTRUSTED, `the source ${url} was not trusted; ${hint}.`);
  return 'answer';
}

const AUTHENTICATION = /Authentication failed|Permission denied|could not read (?:Username|Password)|terminal prompts disabled|Host key verification failed|HTTP[^\n]*\b40[13]\b|error: 40[13]\b|access denied|invalid credentials/iu;

async function pinnedCommit(directory, commit, what) {
  const head = await runChild('git', ['-C', directory, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (head.code !== 0) fail(EXIT.OTHER, `${what} ${directory} is not a Git checkout with a commit.`);
  if (head.stdout.trim() !== commit) fail(EXIT.COMMIT, `${what} ${directory} is at ${head.stdout.trim()}, not at the pinned commit ${commit}.`);
}

/**
 * The directory to build the pinned commit from, for an sdlc checkout given with --sdlc: the checkout itself when it is at the
 * pinned commit, otherwise, when it contains the commit, a clone of it in `temporary` that shares its objects and is checked out
 * at the commit. The checkout is only read: no ref, HEAD, index, working tree or worktree of it changes, and no network is used.
 */
async function checkoutAtPinnedCommit(directory, commit, temporary) {
  const inside = await runChild('git', ['-C', directory, 'rev-parse', '--git-dir']);
  if (inside.code !== 0) fail(EXIT.OTHER, `the sdlc checkout ${directory} is not a Git checkout.`);
  const head = await runChild('git', ['-C', directory, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (head.code === 0 && head.stdout.trim() === commit) return directory;
  const contains = await runChild('git', ['-C', directory, 'cat-file', '-e', `${commit}^{commit}`]);
  if (contains.code !== 0) fail(EXIT.COMMIT, `the sdlc checkout ${directory} does not contain the pinned commit ${commit}; give --sdlc a checkout that does.`);
  const copy = join(temporary, 'checkout');
  const cloned = await runChild('git', ['clone', '--quiet', '--shared', '--no-checkout', '--', directory, copy]);
  if (cloned.code !== 0) fail(EXIT.OTHER, `cloning the sdlc checkout ${directory} to build the pinned commit failed: ${lastLine(cloned.stderr) || `exit status ${cloned.code}`}.`);
  const switched = await runChild('git', ['-C', copy, '-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--detach', commit]);
  if (switched.code !== 0) fail(EXIT.COMMIT, `the sdlc checkout ${directory} does not hold the pinned commit ${commit}: ${lastLine(switched.stderr)}.`);
  await pinnedCommit(copy, commit, 'the copy of the sdlc checkout');
  return copy;
}

async function buildBundle(checkout, output, finalPath) {
  // The build makes its own temporary directory; keeping it inside ours means that a signal cannot leave one behind.
  const scratch = join(dirname(output), 'build-tmp');
  mkdirSync(scratch, { recursive: true });
  const built = await runChild(process.execPath, [join(checkout, 'scripts', 'build-bundle.mjs'), '--out', output, '--final-path', finalPath], { cwd: checkout, env: { TMPDIR: scratch } });
  if (built.code !== 0) fail(EXIT.BUILD, `building the bundle in ${checkout} failed: ${lastLine(built.stderr) || `exit status ${built.code}`}.`);
}

async function download(url, destination, expected) {
  state.controller = new AbortController();
  let response;
  try {
    response = await fetch(url, { signal: state.controller.signal });
  } catch (error) {
    fail(EXIT.OTHER, `cannot download ${url}: ${oneLine(error instanceof Error ? error.message : error)}.`);
  }
  if (response.status === 401 || response.status === 403) fail(EXIT.AUTHENTICATION, `the download of ${url} was refused with HTTP ${response.status}; check your credentials for it.`);
  if (!response.ok || response.body === null) fail(EXIT.OTHER, `the download of ${url} failed with HTTP ${response.status}.`);
  const hash = createHash('sha256');
  const file = createWriteStream(destination);
  try {
    for await (const chunk of response.body) {
      hash.update(chunk);
      if (!file.write(chunk)) await once(file, 'drain');
    }
  } catch (error) {
    file.destroy();
    fail(EXIT.OTHER, `the download of ${url} failed: ${oneLine(error instanceof Error ? error.message : error)}.`);
  }
  file.end();
  await once(file, 'close');
  state.controller = undefined;
  const actual = hash.digest('hex');
  if (actual !== expected) fail(EXIT.INTEGRITY, `the archive ${url} has the sha256 ${actual}, not the pinned ${expected}; nothing was extracted or installed.`);
}

/** Obtain the bundle into `output`: from --sdlc, the first archive or a clone. */
async function obtain(binding, options, home, temporary, output) {
  const finalPath = join(home, binding.id);
  if (options.sdlc !== undefined) {
    await buildBundle(await checkoutAtPinnedCommit(options.sdlc, binding.commit, temporary), output, finalPath);
    return;
  }
  if (binding.archives.length > 0) {
    const archive = binding.archives[0];
    const file = join(temporary, 'archive.tgz');
    await download(archive.url, file, archive.sha256);
    mkdirSync(output, { recursive: true });
    const gunzip = createReadStream(file).pipe(createGunzip());
    const extracted = await runChild('tar', ['-xf', '-', '-C', output], { input: gunzip });
    if (extracted.code !== 0) fail(EXIT.INTEGRITY, `the archive ${archive.url} cannot be extracted: ${lastLine(extracted.stderr) || `exit status ${extracted.code}`}.`);
    return;
  }
  const checkout = join(temporary, 'source');
  const prompts = options.ci ? { GIT_TERMINAL_PROMPT: '0' } : {};
  const cloned = await runChild('git', ['clone', '--quiet', '--no-checkout', '--', binding.url, checkout], { env: prompts });
  if (cloned.code !== 0) {
    if (AUTHENTICATION.test(cloned.stderr)) fail(EXIT.AUTHENTICATION, `git could not authenticate to ${binding.url}: ${lastLine(cloned.stderr)}.`);
    fail(EXIT.OTHER, `cloning ${binding.url} failed: ${lastLine(cloned.stderr) || `exit status ${cloned.code}`}.`);
  }
  const switched = await runChild('git', ['-C', checkout, '-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--detach', binding.commit], { env: prompts });
  if (switched.code !== 0) fail(EXIT.COMMIT, `the clone of ${binding.url} has no commit ${binding.commit}: ${lastLine(switched.stderr)}.`);
  await pinnedCommit(checkout, binding.commit, 'the clone');
  await buildBundle(checkout, output, finalPath);
}

async function installBundle(binding, options, home) {
  const via = options.sdlc !== undefined ? undefined : binding.archives.length > 0 ? binding.archives[0].url : binding.url;
  if (via === undefined && options.sdlc === undefined) fail(EXIT.OTHER, 'the binding lists no archive and no source URL; pass --sdlc <path of an sdlc checkout that contains the pinned commit>.');
  let trust;
  if (via !== undefined) trust = await decideTrust(via, options, home);
  const temporary = await mkdtemp(join(tmpdir(), 'sdlc-init-'));
  state.temporary = temporary;
  const output = join(temporary, 'bundle');
  await obtain(binding, options, home, temporary, output);

  const manifest = readManifest(output);
  if (manifest === undefined) fail(EXIT.INTEGRITY, 'the obtained bundle has no readable bundle.json; nothing was installed.');
  if (manifest.hash !== binding.hash) fail(EXIT.INTEGRITY, `the obtained bundle has the hash ${manifest.hash}, not the pinned ${binding.hash}; nothing was installed.`);
  if (manifest.id !== binding.id) fail(EXIT.INTEGRITY, `the obtained bundle has the id ${manifest.id}, not the pinned ${binding.id}; nothing was installed.`);
  const installed = await runChild(process.execPath, [join(output, 'bin', 'cli.js'), 'bundle', 'install', '--bundle', output, '--json'], { cwd: temporary, env: { SDLC_HOME: home } });
  if (installed.code !== 0) fail(EXIT.INTEGRITY, `installing the bundle ${binding.id} into ${home} failed: ${lastLine(installed.stderr) || `exit status ${installed.code}`}.`);
  if (readManifest(join(home, binding.id))?.hash !== binding.hash) fail(EXIT.INTEGRITY, `${join(home, binding.id)} does not hold the pinned bundle after the install.`);
  if (trust === 'yes' || trust === 'answer') addToAllowList(home, via);
  cleanup();
}

/** Run the bound bundle's own scripts/init.mjs in the repository: the shell code it prints, which is all this script prints. */
async function registerShell(root, home, binding) {
  const script = join(home, binding.id, 'scripts', 'init.mjs');
  if (!existsSync(script)) fail(EXIT.OTHER, `the bundle ${binding.id} in ${home} has no scripts/init.mjs, so the shell cannot be registered; reinstall it (remove ${join(home, binding.id)} and run this script again).`);
  const registered = await runChild(process.execPath, [script], { cwd: root, env: { SDLC_HOME: home } });
  if (registered.code !== 0) fail(EXIT.OTHER, `registering the shell with ${script} failed: ${lastLine(registered.stderr) || `exit status ${registered.code}`}.`);
  return { code: registered.stdout, message: registered.stderr };
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const root = repositoryRoot();
  const binding = readBinding(root);
  if (options.printId) {
    console.log(binding.id);
    return;
  }
  if (satisfies(process.versions.node, binding.node) !== true) fail(EXIT.NODE, `the running Node.js ${process.version} does not satisfy ${binding.node}, the range the bundle ${binding.id} needs; run the script with a Node.js that does.`);

  const home = sdlcHome();
  const bundle = join(home, binding.id);
  if (readManifest(bundle)?.hash !== binding.hash) {
    if (options.offline && options.sdlc === undefined) fail(EXIT.OFFLINE, `the bundle ${binding.id} is not installed in ${home} and --offline forbids fetching it; run the script without --offline, or with --sdlc <path of an sdlc checkout that contains ${binding.commit}>.`);
    await installBundle(binding, options, home);
  }

  const setup = await runChild(process.execPath, [join(bundle, 'scripts', 'install.mjs'), '--from-bundle'], { cwd: root, env: { SDLC_HOME: home } });
  if (setup.code !== 0) fail(EXIT.OTHER, `setting up ${root} with the installer of the bundle ${binding.id} failed: ${lastLine(setup.stderr) || `exit status ${setup.code}`}.`);
  const registered = await registerShell(root, home, binding);
  // Nothing is printed on standard output before this point: a failure above leaves nothing for the shell to evaluate.
  process.stderr.write(`sdlc ${binding.id} is installed in ${home} and ${root} is set up: shim, registry, Git hooks and info/exclude.\n${registered.message}`);
  process.stdout.write(registered.code);
}

try {
  await main();
} catch (error) {
  cleanup();
  const code = error instanceof ExitError ? error.code : EXIT.OTHER;
  console.error(`sdlc: ${oneLine(error instanceof Error ? error.message : error)}`);
  process.exitCode = code;
}
