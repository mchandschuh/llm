#!/usr/bin/env node
// sdlc repository entry script (WI-0169).
//
// scripts/install.mjs commits byte copies of this file as .sdlc/scripts/<name> in every repository
// it binds, beside the pin .sdlc/version.json. The copy runs the sdlc script of its own file name
// (scripts/launch.mjs for launch.mjs, .claude/scripts/<name> for the others) from the sdlc checkout
// that ~/.claude/agents links into, and only when that checkout's package.json version and the
// output of its bin/cli.js --version both equal the pinned version. Otherwise it runs nothing and
// exits 1 with one line on standard error. The file holds no absolute or machine-specific path:
// the checkout is found at run time.

import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { constants, homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TARGETS = {
  'launch.mjs': ['scripts', 'launch.mjs'],
  'sdlc-status.mjs': ['.claude', 'scripts', 'sdlc-status.mjs'],
  'sdlc-dispatch-watch.mjs': ['.claude', 'scripts', 'sdlc-dispatch-watch.mjs'],
  'sdlc-dispatch-preview.mjs': ['.claude', 'scripts', 'sdlc-dispatch-preview.mjs'],
  'sdlc-orchestrator-state.mjs': ['.claude', 'scripts', 'sdlc-orchestrator-state.mjs'],
  'sdlc-run-usage.mjs': ['.claude', 'scripts', 'sdlc-run-usage.mjs'],
};

function refuse(message) {
  process.stderr.write(`sdlc: ${message.replace(/\s+/gu, ' ').trim()}\n`);
  process.exit(1);
}

function installCommand(sdlc) {
  return `node ${sdlc ? join(sdlc, 'scripts', 'install.mjs') : '<sdlc checkout>/scripts/install.mjs'}`;
}

const self = fileURLToPath(import.meta.url);
const name = basename(self);
const pinPath = resolve(dirname(self), '..', 'version.json');
const target = TARGETS[name];
if (!target) refuse(`${name} is not an sdlc entry script; use one of ${Object.keys(TARGETS).join(', ')} in .sdlc/scripts/.`);

let pinned;
try {
  pinned = JSON.parse(readFileSync(pinPath, 'utf8')).version;
} catch {
  pinned = undefined;
}
if (typeof pinned !== 'string' || pinned === '') {
  refuse(`the sdlc version pin .sdlc/version.json (${pinPath}) is missing or has no version; restore it with git, or bind this repository with ${installCommand()} run from it.`);
}

const link = join(homedir(), '.claude', 'agents');
let sdlc;
try {
  sdlc = dirname(dirname(realpathSync(link)));
} catch {
  refuse(`this repository is bound to sdlc ${pinned}, but ~/.claude/agents (${link}) does not exist, so no sdlc checkout was found; run ${installCommand()} from an sdlc ${pinned} checkout in this repository.`);
}

let checkoutVersion;
try {
  checkoutVersion = JSON.parse(readFileSync(join(sdlc, 'package.json'), 'utf8')).version;
} catch {
  checkoutVersion = undefined;
}
if (checkoutVersion !== pinned) {
  const found = typeof checkoutVersion === 'string' ? `has version ${checkoutVersion}` : 'has no package.json version';
  refuse(`this repository is bound to sdlc ${pinned}, but the sdlc checkout ${sdlc} that ~/.claude/agents links into ${found}; check out sdlc ${pinned} there, or rebind this repository with ${installCommand(sdlc)} run from it.`);
}

const cli = join(sdlc, 'bin', 'cli.js');
const probe = spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
if (probe.error || probe.status !== 0) {
  const cause = probe.error ? probe.error.message : probe.signal ? `ended by ${probe.signal}` : `exited ${probe.status}`;
  refuse(`this repository is bound to sdlc ${pinned}, but ${cli} --version failed (${cause}); build sdlc ${pinned} in ${sdlc} with yarn build, or rebind this repository with ${installCommand(sdlc)} run from it.`);
}
const cliVersion = probe.stdout.trim();
if (cliVersion !== pinned) {
  refuse(`this repository is bound to sdlc ${pinned}, but ${cli} --version printed ${cliVersion || 'nothing'}; build sdlc ${pinned} in ${sdlc} with yarn build, or rebind this repository with ${installCommand(sdlc)} run from it.`);
}

// The target keeps the caller's arguments, working directory, environment and standard streams.
// launch.mjs hands the terminal to claude and ignores Ctrl+C, so this process must not end before
// the target does: the terminal delivers SIGINT and SIGQUIT to the whole foreground process group,
// the target included, so they are ignored here; SIGTERM and SIGHUP sent to this process alone are
// passed on.
const child = spawn(process.execPath, [join(sdlc, ...target), ...process.argv.slice(2)], { stdio: 'inherit' });
const ignore = () => {};
const forward = (signal) => child.kill(signal);
process.on('SIGINT', ignore);
process.on('SIGQUIT', ignore);
process.on('SIGTERM', forward);
process.on('SIGHUP', forward);
child.on('error', (error) => refuse(`could not run ${join(sdlc, ...target)}: ${error.message}`));
child.on('exit', (code, signal) => {
  if (signal) {
    for (const name of ['SIGINT', 'SIGQUIT', 'SIGTERM', 'SIGHUP']) process.removeAllListeners(name);
    process.exitCode = 128 + (constants.signals[signal] ?? 0);
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
