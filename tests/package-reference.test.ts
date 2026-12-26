// The reference that ships with the installed package (WI-0086).
//
// One package file is built from the checkout by `npm run package`, into a temporary directory outside the
// checkout, and shared by the cases. Every process a case starts gets an environment of the case's own: a temporary
// HOME and TMPDIR, no `npm_config_*` variable (`npm test` sets them to the user's cache, prefix and npmrc), and a
// registry that cannot be reached. No case reaches the network, a package registry, GitHub or a provider, and none
// reads the user's HOME or the dist/ directory of the checkout.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, posix } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/[/\\]$/u, '');
const UNREACHABLE_REGISTRY = 'http://127.0.0.1:9/';
/** The directories and files of the checkout that the package file must hold as members (package.json `files`). */
const REFERENCE_DIRECTORIES = ['docs', 'samples'];
const REFERENCE_FILES = ['RELEASE.md', 'SKILL.md'];
/** A Markdown inline link or image: `[text](target)` or `![alt](target "title")`. */
const INLINE_LINK = /\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/gu;
/** A Markdown reference definition: `[label]: target`. */
const REFERENCE_DEFINITION = /^ {0,3}\[[^\]\n]+\]:[ \t]*<?(\S+?)>?(?:[ \t].*)?$/gmu;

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
  temporaryRoot ??= mkdtemp(join(tmpdir(), 'llm-package-reference-')).then((directory) => realpath(directory));
  return temporaryRoot;
}

after(async () => {
  if (temporaryRoot) await rm(await temporaryRoot, { recursive: true, force: true });
});

async function freshDirectory(label: string): Promise<string> {
  return mkdtemp(join(await temporary(), `${label}-`));
}

/** A new empty HOME and the environment that uses it. The HOME holds only the npmrc that names an unreachable registry. */
async function isolatedEnvironment(): Promise<{ home: string; env: NodeJS.ProcessEnv }> {
  const home = await freshDirectory('home');
  const scratch = await freshDirectory('tmp');
  await writeFile(join(home, '.npmrc'), `registry=${UNREACHABLE_REGISTRY}\n`);
  return { home, env: { PATH: systemPath(), HOME: home, TMPDIR: scratch } };
}

/** Every regular file below a directory of the checkout, as a path relative to the checkout with `/` separators. */
async function checkoutFilesUnder(directory: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (relative: string): Promise<void> => {
    for (const entry of await readdir(join(repositoryRoot, relative), { withFileTypes: true })) {
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) await visit(child);
      else if (entry.isFile()) found.push(child);
    }
  };
  await visit(directory);
  return found.sort();
}

/** The members of a package file, each with its `package/` prefix. */
async function packageMembers(packageFile: string): Promise<string[]> {
  const { env } = await isolatedEnvironment();
  const listed = await succeed('tar', ['-tzf', packageFile], { cwd: dirname(packageFile), env });
  return listed.stdout.split('\n').filter(Boolean);
}

/** The text of one member of a package file. */
async function packageText(packageFile: string, member: string): Promise<string> {
  const { env } = await isolatedEnvironment();
  return (await succeed('tar', ['-xOzf', packageFile, member], { cwd: dirname(packageFile), env })).stdout;
}

let built: Promise<string> | undefined;

/** The package file of `npm run package -- --out <directory>`, built once for the cases of this file. */
function builtPackage(): Promise<string> {
  built ??= (async () => {
    const outDirectory = await freshDirectory('out');
    const { env } = await isolatedEnvironment();
    await succeed('npm', ['run', 'package', '--', '--out', outDirectory], { cwd: repositoryRoot, env });
    const files = (await readdir(outDirectory)).filter((name) => name.endsWith('.tgz'));
    assert.equal(files.length, 1, `the build wrote ${files.join(', ') || 'no package file'} to ${outDirectory}`);
    return join(outDirectory, files[0]);
  })();
  return built;
}

interface LinkCheck {
  /** How many relative links were checked. */
  readonly checked: number;
  /** Each link that resolves to no member of the package file, as `<linking file> -> <target>`. */
  readonly unresolved: string[];
}

/**
 * Checks the relative links of Markdown texts against the members of a package file. A link with a scheme, or that
 * is only a fragment, is not relative and is not checked. Its fragment and trailing `/` are removed, and the rest is
 * resolved against the directory of the linking file (against the package root when it starts with `/`); it resolves
 * when it is a member or a directory that holds a member.
 */
function checkRelativeLinks(members: readonly string[], texts: readonly { path: string; text: string }[]): LinkCheck {
  const memberSet = new Set(members);
  const unresolved: string[] = [];
  let checked = 0;
  for (const { path, text } of texts) {
    const targets = [...text.matchAll(INLINE_LINK), ...text.matchAll(REFERENCE_DEFINITION)].map((match) => match[1]);
    for (const target of targets) {
      if (/^[a-z][a-z0-9+.-]*:/iu.test(target) || target.startsWith('#')) continue;
      checked += 1;
      const withoutFragment = target.split('#')[0].replace(/\/+$/u, '');
      const resolved = target.startsWith('/')
        ? posix.normalize(posix.join('package', withoutFragment))
        : posix.normalize(posix.join(posix.dirname(path), withoutFragment));
      const inside = resolved === 'package' || resolved.startsWith('package/');
      const exists = inside && (memberSet.has(resolved) || members.some((member) => member.startsWith(`${resolved}/`)));
      if (!exists) unresolved.push(`${path} -> ${target}`);
    }
  }
  return { checked, unresolved };
}

/** The Markdown texts of the package file that the link check reads: its README.md and every Markdown file under docs/. */
async function packagedMarkdown(packageFile: string, members: readonly string[]): Promise<{ path: string; text: string }[]> {
  const paths = ['package/README.md', ...members.filter((member) => /^package\/docs\/.+\.md$/u.test(member))];
  return Promise.all(paths.map(async (path) => ({ path, text: await packageText(packageFile, path) })));
}

// SDLC-TEST-CASE: WI-0086-10000000_TC-PACKAGE-REFERENCE
test('WI-0086-10000000_TC-PACKAGE-REFERENCE the built package file holds the reference files of its README.md', async () => {
  const packageFile = await builtPackage();
  const members = new Set(await packageMembers(packageFile));
  const expected = [
    ...(await Promise.all(REFERENCE_DIRECTORIES.map(checkoutFilesUnder))).flat(),
    ...REFERENCE_FILES,
  ];
  assert.ok(expected.some((path) => path.startsWith('docs/')), 'the checkout holds files under docs/');
  assert.ok(expected.some((path) => path.startsWith('samples/')), 'the checkout holds files under samples/');
  const missing = expected.map((path) => `package/${path}`).filter((member) => !members.has(member));
  assert.deepEqual(missing, [], 'every file under docs/ and samples/ of the checkout, and RELEASE.md and SKILL.md, are members of the package file');
});

// SDLC-TEST-CASE: WI-0086-10000000_TC-PACKAGE-LINKS
test('WI-0086-10000000_TC-PACKAGE-LINKS every relative link of the packaged README.md and docs/ files resolves inside the package', async () => {
  const packageFile = await builtPackage();
  const members = await packageMembers(packageFile);
  const texts = await packagedMarkdown(packageFile, members);
  const packaged = checkRelativeLinks(members, texts);
  assert.ok(packaged.checked > 0, 'the packaged README.md and docs/ files hold relative links to check');
  assert.deepEqual(packaged.unresolved, [], 'no relative link of the packaged files names a target the package file lacks');

  // The control: the same check reports a link to a file the package lacks, so an empty report above is evidence.
  const control = checkRelativeLinks(members, [{ path: 'package/README.md', text: 'See [the missing file](docs/no-such-file.md).' }]);
  assert.deepEqual(control.unresolved, ['package/README.md -> docs/no-such-file.md']);
});
