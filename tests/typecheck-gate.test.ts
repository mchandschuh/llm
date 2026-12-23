import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';

const repositoryRoot = process.cwd();

/** A literal type that no source or test uses, so a diagnostic that names it is the one of an added error. */
const PROBE = 'wi0067-probe';
/** The added error stands in a block, so that it declares no name in a file without imports or exports. */
const PROBE_STATEMENT = `\n{ const probe: 0 = '${PROBE}'; }\n`;
const PROBE_DIAGNOSTIC = `error TS2322: Type '"${PROBE}"' is not assignable to type '0'.`;

interface TypecheckRun {
  readonly code: number;
  readonly output: string;
}

/**
 * The environment of an npm process that takes no configuration and no cache from the user's HOME: `npm test` sets
 * `npm_config_*` variables that name the user's npmrc and cache, and those override HOME.
 */
function isolatedEnvironment(home: string): NodeJS.ProcessEnv {
  const inherited = Object.entries(process.env).filter(([name]) => !name.toLowerCase().startsWith('npm_config_'));
  return { ...Object.fromEntries(inherited), HOME: home, npm_config_update_notifier: 'false' };
}

function typecheck(copy: string, home: string): Promise<TypecheckRun> {
  return new Promise((resolvePromise, reject) => {
    const options = { cwd: copy, env: isolatedEnvironment(home), maxBuffer: 16 * 1024 * 1024 };
    execFile('npm', ['run', 'typecheck'], options, (error, stdout, stderr) => {
      const code = error === null ? 0 : error.code;
      if (typeof code !== 'number') reject(error);
      else resolvePromise({ code, output: `${stdout}${stderr}` });
    });
  });
}

/** Copy what the typecheck script reads into a temporary directory, with a HOME beside the copy. */
async function withRepositoryCopy(run: (copy: string, home: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'llm-typecheck-gate-'));
  try {
    const copy = join(root, 'repository');
    const home = join(root, 'home');
    await mkdir(copy);
    await mkdir(home);
    const configurations = (await readdir(repositoryRoot)).filter((name) => /^tsconfig.*\.json$/u.test(name));
    for (const name of ['package.json', ...configurations]) await copyFile(join(repositoryRoot, name), join(copy, name));
    for (const name of ['src', 'tests']) await cp(join(repositoryRoot, name), join(copy, name), { recursive: true });
    await symlink(join(repositoryRoot, 'node_modules'), join(copy, 'node_modules'), 'dir');
    await run(copy, home);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Every file below `directory`, installed dependencies aside, as paths relative to `copy`. */
async function filesBelow(copy: string, directory: string = copy): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await filesBelow(copy, path));
    else files.push(relative(copy, path));
  }
  return files.sort();
}

async function snapshot(copy: string): Promise<ReadonlyMap<string, string>> {
  const files = await filesBelow(copy);
  return new Map(await Promise.all(files.map(async (file) => [file, await readFile(join(copy, file), 'base64')] as const)));
}

/** Whether the output holds a diagnostic of `file` that ends with `message`. */
function reports(output: string, file: string, message: string): boolean {
  return output.split('\n').some((line) => line.startsWith(`${file}(`) && line.trimEnd().endsWith(message));
}

// SDLC-TEST-CASE: WI-0067-10000000_TC-CLEAN-PASSES
test('WI-0067-10000000_TC-CLEAN-PASSES the typecheck script passes on the sources and tests and writes nothing', async () => {
  await withRepositoryCopy(async (copy, home) => {
    const before = await snapshot(copy);
    const run = await typecheck(copy, home);

    assert.equal(run.code, 0, run.output);
    assert.deepEqual(await snapshot(copy), before);
  });
});

// SDLC-TEST-CASE: WI-0067-10000000_TC-TEST-FILE-ERRORS
test('WI-0067-10000000_TC-TEST-FILE-ERRORS a type error in any test file fails the typecheck script', async () => {
  await withRepositoryCopy(async (copy, home) => {
    const testFiles = (await filesBelow(copy, join(copy, 'tests'))).filter((file) => file.endsWith('.ts'));
    assert.ok(testFiles.includes('tests/typecheck-gate.test.ts'));
    assert.ok(testFiles.some((file) => file.startsWith('tests/support/')));
    for (const file of testFiles) await appendFile(join(copy, file), PROBE_STATEMENT);
    // A new file in a new subdirectory, with two errors that only strict mode reports.
    const strictFile = 'tests/typecheck-probe/strict.ts';
    await mkdir(join(copy, 'tests/typecheck-probe'));
    await writeFile(join(copy, strictFile), [
      'export function implicitAny(value) { return value; }',
      'export const notAString: string = undefined;',
      '',
    ].join('\n'));

    const run = await typecheck(copy, home);

    assert.notEqual(run.code, 0, run.output);
    const unreported = testFiles.filter((file) => !reports(run.output, file, PROBE_DIAGNOSTIC));
    assert.deepEqual(unreported, [], run.output);
    assert.ok(reports(run.output, strictFile, "error TS7006: Parameter 'value' implicitly has an 'any' type."), run.output);
    assert.ok(reports(run.output, strictFile, "error TS2322: Type 'undefined' is not assignable to type 'string'."), run.output);
  });
});

// SDLC-TEST-CASE: WI-0067-10000000_TC-SOURCE-ERROR
test('WI-0067-10000000_TC-SOURCE-ERROR a type error in a source file still fails the typecheck script', async () => {
  await withRepositoryCopy(async (copy, home) => {
    await appendFile(join(copy, 'src/index.ts'), PROBE_STATEMENT);

    const run = await typecheck(copy, home);

    assert.notEqual(run.code, 0, run.output);
    assert.ok(reports(run.output, 'src/index.ts', PROBE_DIAGNOSTIC), run.output);
  });
});
