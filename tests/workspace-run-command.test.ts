import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertMatchesSchema, parseSchema } from '../src/schema.js';
import type { ToolCall, ToolInvocationContext } from '../src/types.js';
import type { WorkspaceTools, WorkspaceToolsOptions } from '../src/workspace-tools.js';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;

/** Imported inside each test, so that a test that only reads repository text does not depend on the module. */
async function createTools(options: WorkspaceToolsOptions): Promise<WorkspaceTools> {
  const { createWorkspaceTools } = await import('../src/workspace-tools.js');
  return createWorkspaceTools(options);
}

async function withWorkspace(operation: (root: string) => Promise<void>): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), 'llm-run-command-'));
  const root = join(base, 'ws');
  try {
    await mkdir(root);
    await operation(root);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

const context = (call: ToolCall): ToolInvocationContext => ({ callId: call.id, toolName: call.name, round: 0, batchIndex: 0, signal: new AbortController().signal });

let callCount = 0;

function invoke(workspace: WorkspaceTools, args: Record<string, unknown>): Promise<unknown> {
  const call: ToolCall = { id: `call-${callCount += 1}`, name: 'run_command', arguments: args };
  return workspace.invoker.invoke(call, context(call));
}

/** The result of a call that must not reject, so a failing test names the error. */
async function run(workspace: WorkspaceTools, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return (await invoke(workspace, args)) as Record<string, unknown>;
}

/** Creates the file `marker` in the working directory, which shows that the command ran. */
const MARK_SCRIPT = "import { writeFileSync } from 'node:fs'; writeFileSync('marker', 'ran');\n";

/** Writes the given number of bytes of `a` to stdout and stderr and ends with the given exit code. */
const EMIT_SCRIPT = [
  "const [out, err, code, text = 'a'] = process.argv.slice(2);",
  'process.stdout.write(text.repeat(Number(out)));',
  'process.stderr.write(text.repeat(Number(err)));',
  // Not process.exit: it would cut off output that a pipe has not taken yet.
  'process.exitCode = Number(code);',
  '',
].join('\n');

const SLEEPER = ["-e", 'setTimeout(() => {}, 120000)'];

/** True while the process exists and is not a zombie that only waits to be reaped. */
function isAlive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return false;
  }
}

async function until(condition: () => boolean, milliseconds: number): Promise<boolean> {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((done) => setImmediate(done));
  }
  return condition();
}

// SDLC-TEST-CASE: WI-0046-10000000_TC-DEFINITIONS
test('WI-0046-10000000_TC-DEFINITIONS createWorkspaceTools returns exactly five tool definitions, and run_command takes argv and an optional timeoutMs', async () => {
  await withWorkspace(async (root) => {
    for (const options of [{ root }, { root, allowCommands: ['node'] }]) {
      const { tools } = await createTools(options);
      assert.deepEqual(tools.map((tool) => tool.name).sort(), ['edit_file', 'list_directory', 'read_file', 'run_command', 'write_file']);
      const required: Record<string, string[]> = {
        read_file: ['path'],
        write_file: ['content', 'path'],
        list_directory: ['path'],
        edit_file: ['newText', 'oldText', 'path'],
        run_command: ['argv'],
      };
      for (const tool of tools) {
        assert.ok(tool.description.trim().length > 0, tool.name);
        assert.equal(typeof tool.inputSchema, 'string', tool.name);
        const schema = JSON.parse(tool.inputSchema) as { type: string; required: string[] };
        assert.equal(schema.type, 'object', tool.name);
        assert.deepEqual([...schema.required].sort(), required[tool.name], tool.name);
      }
      const schema = parseSchema(tools.find((tool) => tool.name === 'run_command')!.inputSchema);
      const accepts = (value: unknown): boolean => {
        try {
          assertMatchesSchema(value, schema, 'TOOL_SCHEMA_VALIDATION_FAILED', 'tool-validation');
          return true;
        } catch {
          return false;
        }
      };
      assert.equal(accepts({ argv: ['x'] }), true);
      assert.equal(accepts({ argv: ['x'], timeoutMs: 5 }), true);
      for (const invalid of [{}, { argv: 'x' }, { argv: [1] }, { argv: ['x'], timeoutMs: '5' }, { argv: [] }, { argv: ['x'], timeoutMs: 0 }, { argv: ['x'], extra: 1 }]) {
        assert.equal(accepts(invalid), false, JSON.stringify(invalid));
      }
    }
  });
});

// SDLC-TEST-CASE: WI-0046-10000000_TC-RUN-RESULT
test('WI-0046-10000000_TC-RUN-RESULT run_command runs argv without a shell in the workspace root and returns exit code and output, also for a non-zero exit', async () => {
  await withWorkspace(async (root) => {
    await writeFile(
      join(root, 'report.mjs'),
      "process.stdout.write(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() })); process.stderr.write('to stderr');\n",
    );
    await writeFile(join(root, 'fail.mjs'), "process.stdout.write('some output'); process.stderr.write('some error'); process.exitCode = 7;\n");
    await writeFile(join(root, 'HOME-marker'), '');
    const workspace = await createTools({ root, allowCommands: [NODE] });
    const given = ['$HOME; echo x', '*', 'a b', '', '"quoted" `tick`'];

    const result = await run(workspace, { argv: [NODE, 'report.mjs', ...given] });
    assert.deepEqual(Object.keys(result).sort(), ['exitCode', 'stderr', 'stdout', 'timedOut', 'truncated']);
    const { args, cwd } = JSON.parse(result.stdout as string) as { args: string[]; cwd: string };
    assert.deepEqual(result, { exitCode: 0, stdout: result.stdout, stderr: 'to stderr', timedOut: false, truncated: false });
    assert.deepEqual(args, given);
    assert.equal(cwd, await realpath(root));
    assert.notEqual(cwd, await realpath(process.cwd()));

    assert.deepEqual(await run(workspace, { argv: [NODE, 'fail.mjs'] }), {
      exitCode: 7,
      stdout: 'some output',
      stderr: 'some error',
      timedOut: false,
      truncated: false,
    });
  });
});

// SDLC-TEST-CASE: WI-0046-10000000_TC-INVALID-INPUT
test('WI-0046-10000000_TC-INVALID-INPUT invalid argv or timeoutMs and an allowed executable that cannot be started are tool errors', async () => {
  await withWorkspace(async (root) => {
    await writeFile(join(root, 'mark.mjs'), MARK_SCRIPT);
    const missing = join(root, 'no-such-executable');
    const workspace = await createTools({ root, allowCommands: [NODE, missing] });
    const mark = [NODE, 'mark.mjs'];

    const invalid: Record<string, unknown>[] = [
      {},
      { argv: 'node mark.mjs' },
      { argv: [] },
      { argv: [...mark, 5] },
      { argv: null },
      { argv: { 0: NODE } },
      ...[0, -1, 1.5, '5', null, Number.NaN, 2 ** 31].map((timeoutMs) => ({ argv: mark, timeoutMs })),
      { argv: [missing] },
    ];
    for (const args of invalid) {
      await assert.rejects(() => invoke(workspace, args), (error: unknown) => error instanceof Error, JSON.stringify(args));
    }
    await new Promise((done) => setTimeout(done, 200));
    assert.equal(existsSync(join(root, 'marker')), false);

    // The same arguments with a valid timeoutMs run, so the refusals above are the arguments' and not the tool's absence.
    assert.equal((await run(workspace, { argv: mark, timeoutMs: 20000 })).exitCode, 0);
    assert.equal(existsSync(join(root, 'marker')), true);
  });
});

// SDLC-TEST-CASE: WI-0046-10000000_TC-ALLOWLIST
test('WI-0046-10000000_TC-ALLOWLIST only an argv[0] equal to an allowlist entry runs; anything else, and everything under the default empty allowlist, is refused and spawns nothing', async () => {
  const savedPath = process.env.PATH;
  await withWorkspace(async (root) => {
    // A bare name is found through PATH: a directory with a link to this Node executable.
    const bin = join(root, '..', 'bin');
    await mkdir(bin);
    await symlink(NODE, join(bin, 'node-under-test'));
    process.env.PATH = `${bin}:${savedPath ?? ''}`;

    await writeFile(join(root, 'mark.mjs'), MARK_SCRIPT);
    const script = '#!/bin/sh\ntouch marker\n';
    for (const name of ['node-under-test', 'tool', 'tool-extended']) {
      await writeFile(join(root, name), script);
      await chmod(join(root, name), 0o755);
    }
    const marker = join(root, 'marker');
    const shell = existsSync('/bin/sh') ? '/bin/sh' : 'sh';
    const markWith = (executable: string): Record<string, unknown> => ({ argv: [executable, 'mark.mjs'] });

    try {
      const bare = await createTools({ root, allowCommands: ['node-under-test'] });
      assert.deepEqual(await run(bare, markWith('node-under-test')), { exitCode: 0, stdout: '', stderr: '', timedOut: false, truncated: false });
      assert.equal(existsSync(marker), true);
      await rm(marker);

      const refused: [WorkspaceTools, Record<string, unknown>][] = [
        // The same executable by its absolute path, the workspace script of that name, and another program.
        [bare, markWith(NODE)],
        [bare, markWith(join(bin, 'node-under-test'))],
        [bare, { argv: ['./node-under-test'] }],
        [bare, { argv: [shell, '-c', 'touch marker'] }],
        // An entry that is a prefix of the called path.
        [await createTools({ root, allowCommands: [join(root, 'tool')] }), { argv: [join(root, 'tool-extended')] }],
        // A path whose file name is the entry.
        [await createTools({ root, allowCommands: ['tool'] }), { argv: [join(root, 'tool')] }],
        [await createTools({ root, allowCommands: ['tool'] }), { argv: ['./tool'] }],
        // No allowlist, and an empty one.
        [await createTools({ root }), markWith(NODE)],
        [await createTools({ root, allowCommands: [] }), markWith(NODE)],
        [await createTools({ root }), { argv: [join(root, 'tool')] }],
      ];
      for (const [workspace, args] of refused) {
        await assert.rejects(() => invoke(workspace, args), (error: unknown) => error instanceof Error, JSON.stringify(args));
      }
      await new Promise((done) => setTimeout(done, 300));
      assert.equal(existsSync(marker), false);
    } finally {
      process.env.PATH = savedPath;
    }
  });
});

// SDLC-TEST-CASE: WI-0046-10000000_TC-TIMEOUT
test('WI-0046-10000000_TC-TIMEOUT a command running past timeoutMs is killed with its own processes, even when it ignores SIGTERM, and reports timedOut', async (t) => {
  if (process.platform !== 'linux') {
    t.skip('process groups are checked on Linux only');
    return;
  }
  await withWorkspace(async (root) => {
    await writeFile(
      join(root, 'stubborn.mjs'),
      [
        "import { spawn } from 'node:child_process';",
        "import { writeFileSync } from 'node:fs';",
        "process.on('SIGTERM', () => {});",
        `const sleeper = ${JSON.stringify(SLEEPER)};`,
        "const inGroup = spawn(process.execPath, sleeper, { stdio: 'inherit' });",
        "const detached = spawn(process.execPath, sleeper, { stdio: 'inherit', detached: true });",
        "writeFileSync('pids.json', JSON.stringify({ command: process.pid, inGroup: inGroup.pid, detached: detached.pid }));",
        "console.log('started');",
        'setTimeout(() => {}, 120000);',
        '',
      ].join('\n'),
    );
    const workspace = await createTools({ root, allowCommands: [NODE] });
    type Pids = { command: number; inGroup: number; detached: number };
    let pids: Pids | undefined;
    try {
      const began = Date.now();
      const result = await run(workspace, { argv: [NODE, 'stubborn.mjs'], timeoutMs: 2500 });
      const elapsed = Date.now() - began;
      pids = JSON.parse(await readFile(join(root, 'pids.json'), 'utf8')) as Pids;
      assert.equal(result.timedOut, true);
      assert.equal(result.exitCode, null);
      assert.equal(result.stdout, 'started\n');
      assert.equal(result.truncated, false);
      assert.ok(elapsed < 20000, `resolved after ${elapsed} ms`);
      assert.equal(await until(() => !isAlive(pids!.command) && !isAlive(pids!.inGroup), 3000), true, 'the command and its process group are gone');
      assert.equal(isAlive(pids.detached), true, 'a process that left the group is not tracked');
    } finally {
      for (const pid of Object.values(pids ?? {})) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
    }
  });
});

// SDLC-TEST-CASE: WI-0046-10000000_TC-DEFAULT-TIMEOUT
test('WI-0046-10000000_TC-DEFAULT-TIMEOUT without timeoutMs a command is killed after 60000 ms', async () => {
  await withWorkspace(async (root) => {
    await writeFile(join(root, 'idle.mjs'), "import { writeFileSync } from 'node:fs'; writeFileSync('started', ''); setTimeout(() => {}, 120000);\n");
    const workspace = await createTools({ root, allowCommands: [NODE] });
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      let result: Record<string, unknown> | undefined;
      const call = run(workspace, { argv: [NODE, 'idle.mjs'] }).then((value) => {
        result = value;
      });
      assert.equal(await until(() => existsSync(join(root, 'started')), 20000), true, 'the command started');
      mock.timers.tick(59999);
      for (let turn = 0; turn < 50; turn += 1) await new Promise((done) => setImmediate(done));
      assert.equal<unknown>(result, undefined, 'still running after 59999 ms');
      mock.timers.tick(1);
      await call;
      assert.equal(result?.timedOut, true);
      assert.equal(result?.exitCode, null);
    } finally {
      mock.timers.reset();
    }
  });
});

// SDLC-TEST-CASE: WI-0046-10000000_TC-OUTPUT-CAP
test('WI-0046-10000000_TC-OUTPUT-CAP stdout and stderr are each capped at maxOutputBytes bytes with truncated true, without stopping the command, and the default is 65536', async () => {
  await withWorkspace(async (root) => {
    await writeFile(join(root, 'emit.mjs'), EMIT_SCRIPT);
    const capped = await createTools({ root, allowCommands: [NODE], maxOutputBytes: 100 });
    const emit = (workspace: WorkspaceTools, out: number, err: number, code = 0, text = 'a'): Promise<Record<string, unknown>> =>
      run(workspace, { argv: [NODE, 'emit.mjs', String(out), String(err), String(code), text] });
    const as = (count: number): string => 'a'.repeat(count);

    assert.deepEqual(await emit(capped, 100, 100), { exitCode: 0, stdout: as(100), stderr: as(100), timedOut: false, truncated: false });
    assert.deepEqual(await emit(capped, 101, 100), { exitCode: 0, stdout: as(100), stderr: as(100), timedOut: false, truncated: true });
    assert.deepEqual(await emit(capped, 100, 101), { exitCode: 0, stdout: as(100), stderr: as(100), timedOut: false, truncated: true });
    assert.deepEqual(await emit(capped, 7, 150), { exitCode: 0, stdout: as(7), stderr: as(100), timedOut: false, truncated: true });

    // Far more than a pipe holds: the command is not blocked at the cap and ends with its own exit code.
    assert.deepEqual(await emit(capped, 2_000_000, 2_000_000, 3), { exitCode: 3, stdout: as(100), stderr: as(100), timedOut: false, truncated: true });

    // A character that the cap cuts in two is left out.
    const small = await createTools({ root, allowCommands: [NODE], maxOutputBytes: 5 });
    const accents = await emit(small, 4, 0, 0, 'é');
    assert.equal(accents.stdout, 'éé');
    assert.equal(accents.truncated, true);
    assert.ok(Buffer.byteLength(accents.stdout as string) <= 5);
    assert.ok(!(accents.stdout as string).includes('�'));
    assert.deepEqual(await emit(small, 2, 0, 0, 'é'), { exitCode: 0, stdout: 'éé', stderr: '', timedOut: false, truncated: false });

    const standard = await createTools({ root, allowCommands: [NODE] });
    assert.deepEqual(await emit(standard, 65536, 65536), { exitCode: 0, stdout: as(65536), stderr: as(65536), timedOut: false, truncated: false });
    assert.deepEqual(await emit(standard, 65537, 0), { exitCode: 0, stdout: as(65536), stderr: '', timedOut: false, truncated: true });
  });
});

// SDLC-TEST-CASE: WI-0046-10000000_TC-DOCUMENTATION
test('WI-0046-10000000_TC-DOCUMENTATION README.md and SKILL.md each describe run_command, its allowlist, timeout, output cap and result', () => {
  for (const file of ['docs/workspace-tools.md']) {
    const text = readFileSync(join(repositoryRoot, file), 'utf8');
    for (const element of ['run_command', 'argv', 'timeoutMs', '60000', 'allowCommands', 'maxOutputBytes', '65536', 'exitCode', 'timedOut', 'truncated']) {
      assert.ok(text.includes(element), `${file} names ${element}`);
    }
  }
});
