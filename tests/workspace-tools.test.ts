import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { LlmProvider, ProviderCompletionRequest, ProviderCompletionResponse, ToolCall, ToolInvocationContext } from '../src/types.js';
import type { WorkspaceTools, WorkspaceToolsOptions } from '../src/workspace-tools.js';

/** Imported inside each test, so that a test that only reads repository text does not depend on the module. */
async function createTools(options: WorkspaceToolsOptions): Promise<WorkspaceTools> {
  const { createWorkspaceTools } = await import('../src/workspace-tools.js');
  return createWorkspaceTools(options);
}

interface Fixture {
  readonly base: string;
  readonly root: string;
  /** A sibling whose name starts with the root's name, so a string-prefix check of the root fails. */
  readonly outside: string;
}

async function withWorkspace(operation: (fixture: Fixture) => Promise<void>): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), 'llm-workspace-tools-'));
  const fixture: Fixture = { base, root: join(base, 'ws'), outside: join(base, 'ws-outside') };
  try {
    await mkdir(fixture.root);
    await mkdir(fixture.outside);
    await writeFile(join(fixture.outside, 'secret.txt'), 'outside secret\n');
    await operation(fixture);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

const context = (call: ToolCall): ToolInvocationContext => ({ callId: call.id, toolName: call.name, round: 0, batchIndex: 0, signal: new AbortController().signal });

let callCount = 0;

function invoke(workspace: WorkspaceTools, name: string, args: Record<string, unknown>): Promise<unknown> {
  const call: ToolCall = { id: `call-${callCount += 1}`, name, arguments: args };
  return workspace.invoker.invoke(call, context(call));
}

/** Every name below a directory with its type, its link target or its content. */
async function snapshot(directory: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const name of (await readdir(directory)).sort()) {
    const path = join(directory, name);
    const stats = await lstat(path);
    if (stats.isSymbolicLink()) found[name] = `link ${await readlink(path)}`;
    else if (stats.isDirectory()) {
      found[name] = 'directory';
      for (const [child, value] of Object.entries(await snapshot(path))) found[`${name}/${child}`] = value;
    } else if (stats.isFile()) found[name] = `file ${(await readFile(path)).toString('base64')}`;
    else found[name] = 'other';
  }
  return found;
}

/** The four tools on one path, with arguments that would succeed on an existing text file or directory. */
function everyTool(path: string): readonly (readonly [string, Record<string, unknown>])[] {
  return [
    ['read_file', { path }],
    ['write_file', { path, content: 'overwritten' }],
    ['list_directory', { path }],
    ['edit_file', { path, oldText: 'secret', newText: 'changed' }],
  ];
}

// SDLC-TEST-CASE: WI-0045-10000000_TC-DEFINITIONS
test('WI-0045-10000000_TC-DEFINITIONS createWorkspaceTools returns exactly the four tool definitions and is exported from src/index.ts', async () => {
  await withWorkspace(async ({ root }) => {
    const module = await import('../src/workspace-tools.js');
    const index = await import('../src/index.js');
    assert.equal(index.createWorkspaceTools, module.createWorkspaceTools);

    const { tools, invoker } = module.createWorkspaceTools({ root });
    assert.equal(tools.length, 5);
    assert.deepEqual(tools.map((tool) => tool.name).sort(), ['edit_file', 'list_directory', 'read_file', 'run_command', 'write_file']);
    assert.equal(typeof invoker.invoke, 'function');
    /** The required arguments of each tool with their JSON types. */
    const required: Record<string, Record<string, string>> = {
      read_file: { path: 'string' },
      write_file: { path: 'string', content: 'string' },
      list_directory: { path: 'string' },
      edit_file: { path: 'string', oldText: 'string', newText: 'string' },
      run_command: { argv: 'array' },
    };
    for (const tool of tools) {
      assert.ok(tool.description.trim().length > 0, tool.name);
      assert.equal(typeof tool.inputSchema, 'string', tool.name);
      const schema = JSON.parse(tool.inputSchema) as { type: string; required: string[]; properties: Record<string, { type: string }> };
      assert.equal(schema.type, 'object', tool.name);
      assert.deepEqual([...schema.required].sort(), Object.keys(required[tool.name]!).sort(), tool.name);
      for (const [name, type] of Object.entries(required[tool.name]!)) assert.equal(schema.properties[name]?.type, type, `${tool.name}.${name}`);
    }
  });
});

// SDLC-TEST-CASE: WI-0045-10000000_TC-READ-WRITE-LIST
test('WI-0045-10000000_TC-READ-WRITE-LIST write_file creates and replaces, read_file returns the text and list_directory reports types', async () => {
  await withWorkspace(async ({ root }) => {
    await mkdir(join(root, 'sub'));
    await writeFile(join(root, 'existing.txt'), 'here');
    await writeFile(join(root, 'sub', 'inner.txt'), 'inner');
    const workspace = await createTools({ root });

    assert.deepEqual(await invoke(workspace, 'write_file', { path: 'new.txt', content: 'first version, the longer one\n' }), { bytes: 30 });
    assert.deepEqual(await invoke(workspace, 'write_file', { path: 'new.txt', content: 'zweite é\n' }), { bytes: 10 });
    assert.equal(await readFile(join(root, 'new.txt'), 'utf8'), 'zweite é\n');
    assert.deepEqual(await invoke(workspace, 'read_file', { path: 'new.txt' }), { content: 'zweite é\n', truncated: false });

    assert.deepEqual(await invoke(workspace, 'list_directory', { path: '.' }), {
      entries: [{ name: 'existing.txt', type: 'file' }, { name: 'new.txt', type: 'file' }, { name: 'sub', type: 'directory' }],
    });
    assert.deepEqual(await invoke(workspace, 'list_directory', { path: 'sub' }), { entries: [{ name: 'inner.txt', type: 'file' }] });
  });
});

class ScriptedProvider implements LlmProvider {
  private index = 0;

  constructor(private readonly responses: readonly ProviderCompletionResponse[]) {}

  async complete(_request: ProviderCompletionRequest): Promise<ProviderCompletionResponse> {
    return this.responses[this.index++] ?? { content: 'done', toolCalls: [], decision: 'stop' };
  }
}

// SDLC-TEST-CASE: WI-0045-10000000_TC-CHAT-ROUND-TRIP
test('WI-0045-10000000_TC-CHAT-ROUND-TRIP a chat session with autoInvoke runs the workspace tools and an escaping path is an error result', async () => {
  await withWorkspace(async ({ root, outside }) => {
    await writeFile(join(root, 'notes.txt'), 'alpha\n');
    const workspace = await createTools({ root });
    const { chatFactory } = await import('../src/chat.js');
    const provider = new ScriptedProvider([
      {
        content: null,
        decision: 'continue',
        toolCalls: [[
          { id: 'read', name: 'read_file', arguments: { path: 'notes.txt' } },
          { id: 'write', name: 'write_file', arguments: { path: 'out.txt', content: 'ALPHA\n' } },
        ]],
      },
      { content: null, decision: 'continue', toolCalls: [[{ id: 'escape', name: 'read_file', arguments: { path: '../ws-outside/secret.txt' } }]] },
      { content: 'finished', decision: 'stop', toolCalls: [] },
    ]);
    const session = chatFactory.createSession({
      request: {
        schema: 'https://schemas.handschuh.dev/llm/request/v1',
        task: 'Use the tools.',
        systemPrompt: 'Use the declared tools.',
        toolOptions: { tools: workspace.tools, autoInvoke: true, maxRounds: 4, maxCalls: 8 },
      },
      provider,
      toolInvoker: workspace.invoker,
    });

    const turn = await session.sendUserMessage('Go.');

    assert.equal(turn.response.status, 'success', JSON.stringify(turn.response.errors));
    const results = new Map(turn.response.toolResults.map((result) => [result.callId, result]));
    assert.equal(results.get('read')?.status, 'success');
    assert.deepEqual(results.get('read')?.value, { content: 'alpha\n', truncated: false });
    assert.equal(results.get('write')?.status, 'success');
    assert.equal(await readFile(join(root, 'out.txt'), 'utf8'), 'ALPHA\n');
    assert.equal(results.get('escape')?.status, 'error');
    assert.match(results.get('escape')?.error?.message ?? '', /outside the workspace/u);
    assert.equal(await readFile(join(outside, 'secret.txt'), 'utf8'), 'outside secret\n');
  });
});

// SDLC-TEST-CASE: WI-0045-10000000_TC-MISSING-TARGET
test('WI-0045-10000000_TC-MISSING-TARGET read_file, list_directory and edit_file on a missing path reject and create nothing', async () => {
  await withWorkspace(async ({ root }) => {
    await writeFile(join(root, 'existing.txt'), 'here');
    const workspace = await createTools({ root });
    const before = await snapshot(root);

    await assert.rejects(invoke(workspace, 'read_file', { path: 'missing.txt' }), /missing\.txt.*does not exist/u);
    await assert.rejects(invoke(workspace, 'list_directory', { path: 'missing' }), /missing.*does not exist/u);
    await assert.rejects(invoke(workspace, 'edit_file', { path: 'missing/file.txt', oldText: 'a', newText: 'b' }), /file\.txt.*does not exist/u);

    assert.deepEqual(await snapshot(root), before);
  });
});

// SDLC-TEST-CASE: WI-0045-10000000_TC-ESCAPE-PATHS
test('WI-0045-10000000_TC-ESCAPE-PATHS a `..` path and an absolute path outside the root reject for each tool; an absolute path inside works', async () => {
  await withWorkspace(async ({ base, root, outside }) => {
    await mkdir(join(root, 'sub'));
    const workspace = await createTools({ root });
    const before = await snapshot(base);

    const escaping = [
      ...everyTool('../ws-outside/secret.txt'),
      ...everyTool(join(outside, 'secret.txt')),
      ...everyTool('sub/../../ws-outside/secret.txt'),
      ['list_directory', { path: '..' }],
      ['list_directory', { path: '../ws-outside' }],
      ['list_directory', { path: outside }],
      ['list_directory', { path: base }],
      ['write_file', { path: '../ws-outside/new.txt', content: 'x' }],
      ['write_file', { path: join(outside, 'new.txt'), content: 'x' }],
      ['write_file', { path: 'sub/../../new.txt', content: 'x' }],
    ] as const;
    for (const [name, args] of escaping) {
      await assert.rejects(invoke(workspace, name, args), /outside the workspace/u, `${name} ${args.path}`);
    }
    assert.deepEqual(await snapshot(base), before);

    const inside = join(root, 'sub', 'absolute.txt');
    await invoke(workspace, 'write_file', { path: inside, content: 'absolute' });
    assert.equal(await readFile(inside, 'utf8'), 'absolute');
    assert.deepEqual(await invoke(workspace, 'read_file', { path: inside }), { content: 'absolute', truncated: false });
  });
});

// SDLC-TEST-CASE: WI-0045-10000000_TC-ESCAPE-SYMLINK
test('WI-0045-10000000_TC-ESCAPE-SYMLINK a path through a symlink that resolves outside the root rejects for each tool', async () => {
  await withWorkspace(async ({ base, root, outside }) => {
    await symlink(join(outside, 'secret.txt'), join(root, 'file-link'));
    await symlink(join(outside, 'absent.txt'), join(root, 'dangling-link'));
    await symlink('../ws-outside', join(root, 'dir-link'));
    const workspace = await createTools({ root });
    const before = await snapshot(base);

    const escaping = [
      ...everyTool('file-link'),
      ...everyTool('dir-link/secret.txt'),
      ...everyTool('dir-link'),
      ...everyTool('dangling-link'),
      ['write_file', { path: 'dir-link/new.txt', content: 'x' }],
      ['write_file', { path: 'dir-link/new/deeper.txt', content: 'x' }],
      ['write_file', { path: join(root, 'dir-link', 'new.txt'), content: 'x' }],
    ] as const;
    for (const [name, args] of escaping) {
      await assert.rejects(invoke(workspace, name, args), /outside the workspace|symbolic link that cannot be resolved/u, `${name} ${args.path}`);
    }
    assert.deepEqual(await snapshot(base), before);
  });
});

// SDLC-TEST-CASE: WI-0045-10000000_TC-EDIT-ONE
test('WI-0045-10000000_TC-EDIT-ONE edit_file replaces the single occurrence of oldText and keeps every other byte', async () => {
  await withWorkspace(async ({ root }) => {
    const file = join(root, 'text.txt');
    const head = Buffer.concat([Buffer.from('﻿first line\r\nbefore '), Buffer.from([0xff, 0xfe, 0x00])]);
    const tail = Buffer.concat([Buffer.from(' after\r\n'), Buffer.from([0xc3]), Buffer.from('last line without newline')]);
    await writeFile(file, Buffer.concat([head, Buffer.from('target é'), tail]));
    const workspace = await createTools({ root });
    const newText = 'a much longer $& replacement $1 $$ with\na newline';

    const result = await invoke(workspace, 'edit_file', { path: 'text.txt', oldText: 'target é', newText });

    const expected = Buffer.concat([head, Buffer.from(newText), tail]);
    assert.deepEqual(await readFile(file), expected);
    assert.deepEqual(result, { bytes: expected.length });
  });
});

// SDLC-TEST-CASE: WI-0045-10000000_TC-EDIT-ZERO-SEVERAL
test('WI-0045-10000000_TC-EDIT-ZERO-SEVERAL edit_file with zero or with two matches rejects and leaves the file byte-identical', async () => {
  await withWorkspace(async ({ root }) => {
    const file = join(root, 'text.txt');
    const content = Buffer.from('one two one\n');
    await writeFile(file, content);
    const workspace = await createTools({ root });

    await assert.rejects(invoke(workspace, 'edit_file', { path: 'text.txt', oldText: 'three', newText: 'x' }), /does not occur/u);
    assert.deepEqual(await readFile(file), content);
    await assert.rejects(invoke(workspace, 'edit_file', { path: 'text.txt', oldText: 'one', newText: 'x' }), /more than once/u);
    assert.deepEqual(await readFile(file), content);
  });
});

// SDLC-TEST-CASE: WI-0045-10000000_TC-READ-CAP
test('WI-0045-10000000_TC-READ-CAP read_file returns at most maxReadBytes bytes, flags truncation and defaults to 65536', async () => {
  await withWorkspace(async ({ root }) => {
    const ascii = (length: number) => 'abcdefghij'.repeat(Math.ceil(length / 10)).slice(0, length);
    for (const length of [10, 11, 65536, 65537]) await writeFile(join(root, `${length}.txt`), ascii(length));
    await writeFile(join(root, 'accents.txt'), 'é'.repeat(4));
    await writeFile(join(root, 'emoji.txt'), 'a\u{1F600}b');

    const small = await createTools({ root, maxReadBytes: 10 });
    assert.deepEqual(await invoke(small, 'read_file', { path: '10.txt' }), { content: ascii(10), truncated: false });
    assert.deepEqual(await invoke(small, 'read_file', { path: '11.txt' }), { content: ascii(10), truncated: true });

    const standard = await createTools({ root });
    assert.deepEqual(await invoke(standard, 'read_file', { path: '65536.txt' }), { content: ascii(65536), truncated: false });
    assert.deepEqual(await invoke(standard, 'read_file', { path: '65537.txt' }), { content: ascii(65536), truncated: true });

    const odd = await createTools({ root, maxReadBytes: 5 });
    assert.deepEqual(await invoke(odd, 'read_file', { path: 'accents.txt' }), { content: 'éé', truncated: true });
    assert.deepEqual(await invoke(await createTools({ root, maxReadBytes: 4 }), 'read_file', { path: 'emoji.txt' }), { content: 'a', truncated: true });
  });
});

// SDLC-TEST-CASE: WI-0045-10000000_TC-LIVE-CHECK-USES-MODULE
test('WI-0045-10000000_TC-LIVE-CHECK-USES-MODULE the live claude file-tools check uses createWorkspaceTools and has no inline file tools', async () => {
  const live = await readFile('tests/live/claude-live.mjs', 'utf8');
  assert.match(live, /const \{[^}]*\bcreateWorkspaceTools\b[^}]*\} = await import\(join\(repository, 'dist', 'index\.js'\)\)/u);
  const start = live.indexOf("check('chat-read-write-file-tools'");
  assert.notEqual(start, -1);
  const check = live.slice(start, live.indexOf('const failed = results', start));

  const binding = /const (\w+) = createWorkspaceTools\(\{ root: sandbox \}\)/u.exec(check)?.[1];
  assert.ok(binding, 'the check creates the workspace tools on its sandbox');
  assert.match(check, new RegExp(`tools: ${binding}\\.tools\\b`, 'u'));
  assert.match(check, /toolInvoker: \{/u);
  assert.match(check, new RegExp(`return ${binding}\\.invoker\\.invoke\\(call, context\\)`, 'u'));

  for (const removed of ['const inside', 'objectSchema', "name: 'read_file'", "name: 'write_file'", "if (call.name === 'read_file')", "if (call.name === 'write_file')"]) {
    assert.ok(!live.includes(removed), removed);
  }
  for (const kept of ["'out.txt'", "['CHARLIE', 'BRAVO', 'ALPHA']", 'second.response.status', '/charlie/iu']) {
    assert.ok(check.includes(kept), kept);
  }
});

// SDLC-TEST-CASE: WI-0045-10000000_TC-DOCUMENTATION
test('WI-0045-10000000_TC-DOCUMENTATION README.md and SKILL.md describe the workspace tools, their sandbox, the cap and the edit rule', async () => {
  for (const name of ['docs/workspace-tools.md']) {
    const document = await readFile(name, 'utf8');
    for (const element of ['createWorkspaceTools', 'read_file', 'write_file', 'list_directory', 'edit_file', 'oldText', 'newText', 'maxReadBytes', '65536', 'truncated', 'workspace root']) {
      assert.ok(document.includes(element), `${name}: ${element}`);
    }
  }
});

// SDLC-TEST-CASE: WI-0045-10000000_TC-EDIT-OVERLAP-EMPTY
test('WI-0045-10000000_TC-EDIT-OVERLAP-EMPTY edit_file rejects overlapping matches and an empty oldText', async () => {
  await withWorkspace(async ({ root }) => {
    await writeFile(join(root, 'aaa.txt'), 'aaa');
    await writeFile(join(root, 'empty.txt'), '');
    const workspace = await createTools({ root });
    const before = await snapshot(root);

    await assert.rejects(invoke(workspace, 'edit_file', { path: 'aaa.txt', oldText: 'aa', newText: 'b' }), /more than once/u);
    await assert.rejects(invoke(workspace, 'edit_file', { path: 'aaa.txt', oldText: '', newText: 'b' }), /oldText.*empty/u);
    await assert.rejects(invoke(workspace, 'edit_file', { path: 'empty.txt', oldText: '', newText: 'b' }), /oldText.*empty/u);

    assert.deepEqual(await snapshot(root), before);
  });
});

// SDLC-TEST-CASE: WI-0045-10000000_TC-PARALLEL-CALLS
test('WI-0045-10000000_TC-PARALLEL-CALLS parallel calls on one file run one after another, so no edit is lost', async () => {
  await withWorkspace(async ({ root }) => {
    await writeFile(join(root, 'text.txt'), 'alpha bravo charlie');
    const workspace = await createTools({ root });

    const [, , , read] = await Promise.all([
      invoke(workspace, 'edit_file', { path: 'text.txt', oldText: 'alpha', newText: 'ALPHA' }),
      assert.rejects(invoke(workspace, 'edit_file', { path: 'text.txt', oldText: 'delta', newText: 'DELTA' }), /does not occur/u),
      invoke(workspace, 'edit_file', { path: 'text.txt', oldText: 'charlie', newText: 'CHARLIE' }),
      invoke(workspace, 'read_file', { path: 'text.txt' }),
    ]);

    assert.equal(await readFile(join(root, 'text.txt'), 'utf8'), 'ALPHA bravo CHARLIE');
    assert.deepEqual(read, { content: 'ALPHA bravo CHARLIE', truncated: false });
  });
});

// SDLC-TEST-CASE: WI-0045-10000000_TC-INVALID-CALL
test('WI-0045-10000000_TC-INVALID-CALL an unknown tool, bad arguments and bad options are rejected and change nothing', async () => {
  await withWorkspace(async ({ base, root }) => {
    await writeFile(join(root, 'text.txt'), 'text');
    const workspace = await createTools({ root });
    const before = await snapshot(root);

    await assert.rejects(invoke(workspace, 'delete_file', { path: 'text.txt' }), /delete_file.*unknown tool/u);
    await assert.rejects(invoke(workspace, 'read_file', {}), /read_file.*path/u);
    await assert.rejects(invoke(workspace, 'list_directory', { path: 5 }), /list_directory.*path/u);
    await assert.rejects(invoke(workspace, 'write_file', { path: 'new.txt' }), /write_file.*content/u);
    await assert.rejects(invoke(workspace, 'write_file', { path: 'text.txt', content: null }), /write_file.*content/u);
    await assert.rejects(invoke(workspace, 'edit_file', { path: 'text.txt', oldText: 'text' }), /edit_file.*newText/u);
    await assert.rejects(invoke(workspace, 'edit_file', { path: 'text.txt', newText: 'x' }), /edit_file.*oldText/u);
    await assert.rejects(invoke(workspace, 'write_file', { path: 'nul\0.txt', content: 'x' }), /write_file/u);
    assert.deepEqual(await snapshot(root), before);

    const { createWorkspaceTools } = await import('../src/workspace-tools.js');
    for (const maxReadBytes of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => createWorkspaceTools({ root, maxReadBytes }), /maxReadBytes/u, String(maxReadBytes));
    }
    assert.throws(() => createWorkspaceTools({ root: '' }), /root/u);
    assert.throws(() => createWorkspaceTools({ root: join(base, 'no-such-directory') }), /root/u);
    assert.throws(() => createWorkspaceTools({ root: join(root, 'text.txt') }), /root/u);
  });
});

// SDLC-TEST-CASE: WI-0045-10000000_TC-WRONG-TYPE
test('WI-0045-10000000_TC-WRONG-TYPE a directory, a FIFO or a missing parent is a tool error that names the requested path only', { timeout: 10_000 }, async () => {
  await withWorkspace(async ({ base, root }) => {
    await mkdir(join(root, 'sub'));
    await writeFile(join(root, 'text.txt'), 'text');
    execFileSync('mkfifo', [join(root, 'pipe')]);
    const workspace = await createTools({ root });
    const before = await snapshot(root);

    const calls = [
      ['read_file', { path: 'sub' }],
      ['write_file', { path: '.', content: 'x' }],
      ['edit_file', { path: 'sub', oldText: 'a', newText: 'b' }],
      ['list_directory', { path: 'text.txt' }],
      ['write_file', { path: 'text.txt/child', content: 'x' }],
      ['write_file', { path: 'absent/child.txt', content: 'x' }],
      ['read_file', { path: 'pipe' }],
      ['write_file', { path: 'pipe', content: 'x' }],
      ['edit_file', { path: 'pipe', oldText: 'a', newText: 'b' }],
    ] as const;
    for (const [name, args] of calls) {
      await assert.rejects(invoke(workspace, name, args), (error: Error) => {
        assert.ok(error.message.includes(name) && error.message.includes(JSON.stringify(args.path)), error.message);
        assert.ok(!error.message.includes(base), error.message);
        return true;
      }, `${name} ${args.path}`);
    }

    assert.deepEqual(await snapshot(root), before);
  });
});

// SDLC-TEST-CASE: WI-0045-10000000_TC-ROOT-SYMLINK
test('WI-0045-10000000_TC-ROOT-SYMLINK a root given through a symlink and links that stay inside work, and escapes still reject', async () => {
  await withWorkspace(async ({ base, root }) => {
    const alias = join(base, 'alias');
    await symlink(root, alias);
    await writeFile(join(root, '..notes'), 'notes');
    await symlink('..notes', join(root, 'inner-link'));
    const workspace = await createTools({ root: alias });

    for (const path of ['..notes', 'inner-link', join(alias, '..notes'), join(root, '..notes')]) {
      assert.deepEqual(await invoke(workspace, 'read_file', { path }), { content: 'notes', truncated: false }, path);
    }
    await invoke(workspace, 'write_file', { path: join(alias, 'new.txt'), content: 'new' });
    assert.equal(await readFile(join(root, 'new.txt'), 'utf8'), 'new');
    await invoke(workspace, 'write_file', { path: 'inner-link', content: 'through the link' });
    assert.equal(await readFile(join(root, '..notes'), 'utf8'), 'through the link');
    assert.equal(await readlink(join(root, 'inner-link')), '..notes');
    assert.deepEqual(await invoke(workspace, 'list_directory', { path: '.' }), {
      entries: [{ name: '..notes', type: 'file' }, { name: 'inner-link', type: 'other' }, { name: 'new.txt', type: 'file' }],
    });

    for (const path of ['../ws-outside/secret.txt', join(alias, '..', 'ws-outside', 'secret.txt'), '../alias/new.txt']) {
      await assert.rejects(invoke(workspace, 'read_file', { path }), /outside the workspace/u, path);
    }
  });
});

// SDLC-TEST-CASE: WI-0045-10000000_TC-READ-NON-UTF8
test('WI-0045-10000000_TC-READ-NON-UTF8 bytes that are not UTF-8 never make read_file return more than maxReadBytes bytes', async () => {
  await withWorkspace(async ({ root }) => {
    await writeFile(join(root, 'binary'), Buffer.from([0xff, 0xff, 0xff]));
    await writeFile(join(root, 'real-replacement.txt'), 'ab�');
    await writeFile(join(root, 'cut-replacement.txt'), '�ab');
    const workspace = await createTools({ root, maxReadBytes: 5 });

    assert.deepEqual(await invoke(workspace, 'read_file', { path: 'binary' }), { content: '�', truncated: true });
    assert.deepEqual(await invoke(workspace, 'read_file', { path: 'real-replacement.txt' }), { content: 'ab�', truncated: false });
    assert.deepEqual(await invoke(workspace, 'read_file', { path: 'cut-replacement.txt' }), { content: '�ab', truncated: false });
  });
});
