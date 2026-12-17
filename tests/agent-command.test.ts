import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { main } from '../src/cli.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE = resolve(repositoryRoot, 'tests/fixtures/fake-claude.mjs');
const AGENT_RUN_ID = 'https://schemas.handschuh.dev/llm/agent-run/v1';

interface Captured {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface Invocation {
  readonly argv: readonly string[];
  readonly stdin: string;
}

interface FakeResponse {
  readonly stdout: unknown;
  readonly stderr?: string;
  readonly exitCode?: number;
}

interface Fake {
  invocations(): Promise<Invocation[]>;
}

/** FIX-FAKE-CLAUDE: the reply envelope of the claude CLI for a structured output. */
const success = (structuredOutput: unknown): FakeResponse => ({ stdout: { subtype: 'success', is_error: false, structured_output: structuredOutput } });

/** A reply that calls tools; each call is [id, name, arguments]. */
const toolReply = (...calls: readonly (readonly [string, string, Record<string, unknown>])[]): FakeResponse => success({
  decision: 'continue',
  toolCalls: calls.map(([id, name, args]) => ({ id, name, arguments: args })),
});

const finalReply = (text: string): FakeResponse => success({ decision: 'stop', output: text });

const failingReply: FakeResponse = { stdout: { subtype: 'error_during_execution', is_error: true, result: 'the fake provider failed' }, exitCode: 1 };

/** FIX-FAKE-CLAUDE: replies come one per invocation, in order, and the last one repeats. */
async function withFake<T>(responses: readonly FakeResponse[], operation: (fake: Fake) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'llm-agent-fake-'));
  const log = join(root, 'invocations.jsonl');
  const responsesPath = join(root, 'responses.json');
  await writeFile(responsesPath, JSON.stringify(responses));
  const overrides = { LLM_CLAUDE_EXECUTABLE: FAKE, FAKE_CLAUDE_RESPONSES: responsesPath, FAKE_CLAUDE_LOG: log };
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  const fake: Fake = {
    async invocations() {
      try {
        return (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as Invocation);
      } catch {
        return [];
      }
    },
  };
  try {
    return await operation(fake);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

/** FIX-TEMP-DIRS: a temporary base directory, removed afterwards. */
async function withTemp<T>(operation: (base: string) => Promise<T>): Promise<T> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'llm-agent-')));
  try {
    return await operation(base);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

/** Run `llm` in `cwd` with the given arguments, in an environment without a chat session or the user's home, and capture what it prints. */
async function run(args: readonly string[], cwd: string): Promise<Captured> {
  let stdout = '';
  let stderr = '';
  const originalStdout = process.stdout.write.bind(process.stdout);
  const originalStderr = process.stderr.write.bind(process.stderr);
  const originalLog = console.log;
  const originalDirectory = process.cwd();
  const previous = { HOME: process.env.HOME, LLM_CHAT_ID: process.env.LLM_CHAT_ID, LLM_CONFIG: process.env.LLM_CONFIG };
  process.env.HOME = cwd;
  delete process.env.LLM_CHAT_ID;
  delete process.env.LLM_CONFIG;
  process.chdir(cwd);
  process.stdout.write = ((chunk: string | Uint8Array) => { stdout += String(chunk); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => { stderr += String(chunk); return true; }) as typeof process.stderr.write;
  console.log = (...values: unknown[]) => { stdout += `${values.join(' ')}\n`; };
  try {
    const exitCode = await main(args);
    return { exitCode, stdout, stderr };
  } finally {
    process.stdout.write = originalStdout;
    process.stderr.write = originalStderr;
    console.log = originalLog;
    process.chdir(originalDirectory);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** FIX-AGENT-RUN-SCHEMA: agent-run/v1 compiled with Ajv 2020, as tests/variant-digest.test.ts compiles variant/v1. */
async function agentRunSchema(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(repositoryRoot, 'schemas/agent-run/v1/agent-run.schema.json'), 'utf8')) as Record<string, unknown>;
}

async function agentRunValidator() {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  return ajv.compile(await agentRunSchema());
}

interface AgentRunDocument {
  readonly schema: string;
  readonly runId: string;
  readonly stopReason: string;
  readonly rounds: number;
  readonly toolCalls: number;
  readonly output: string | null;
  readonly errors: readonly { readonly code: string; readonly message: string }[];
}

/** Parses one printed agent-run document and checks it against agent-run/v1. */
async function document(text: string): Promise<AgentRunDocument> {
  const validate = await agentRunValidator();
  const parsed = JSON.parse(text) as unknown;
  assert.equal(validate(parsed), true, JSON.stringify(validate.errors));
  return parsed as AgentRunDocument;
}

function flagValue(invocation: Invocation, flag: string): string | undefined {
  const index = invocation.argv.indexOf(flag);
  return index === -1 ? undefined : invocation.argv[index + 1];
}

/** The tool names a provider call offers: the `<tools>` of its stdin and the calls its `--json-schema` admits, which must agree. */
function offeredTools(invocation: Invocation): string[] {
  const listed = /<tools><!\[CDATA\[(.*?)\]\]><\/tools>/su.exec(invocation.stdin);
  assert.ok(listed, 'the request lists its tools on stdin');
  const fromStdin = (JSON.parse(listed[1]!) as { name: string }[]).map((tool) => tool.name).sort();
  const schema = JSON.parse(flagValue(invocation, '--json-schema')!) as { properties: { toolCalls: { items: { anyOf: { properties: { name: { const: string } } }[] } } } };
  const fromSchema = schema.properties.toolCalls.items.anyOf.map((call) => call.properties.name.const).sort();
  assert.deepEqual(fromSchema, fromStdin);
  return fromStdin;
}

/** The content of the tool message that answers the call `id` in the stdin of a provider call, or undefined. */
function toolMessage(invocation: Invocation, id: string): string | undefined {
  return new RegExp(`<message role="tool" toolCallId="${id}"><!\\[CDATA\\[(.*?)\\]\\]></message>`, 'su').exec(invocation.stdin)?.[1];
}

// SDLC-TEST-CASE: WI-0047-10000000_TC-DEFAULT-WORKSPACE-TOOLS
test('WI-0047-10000000_TC-DEFAULT-WORKSPACE-TOOLS without --workspace and --tools the model is offered read_file and list_directory rooted at the current directory', async () => {
  await withTemp(async (base) => {
    const current = join(base, 'current');
    await mkdir(current);
    await writeFile(join(current, 'marker.txt'), 'here');
    await withFake([toolReply(['c1', 'list_directory', { path: '.' }]), finalReply('listed')], async (fake) => {
      const result = await run(['agent', 'What is here?'], current);
      assert.equal(result.exitCode, 0, result.stderr);
      const invocations = await fake.invocations();
      assert.equal(invocations.length, 2);
      for (const invocation of invocations) assert.deepEqual(offeredTools(invocation), ['list_directory', 'read_file']);
      assert.match(toolMessage(invocations[1]!, 'c1') ?? '', /marker\.txt/u);
    });
  });
});

// SDLC-TEST-CASE: WI-0047-10000000_TC-READ-ONLY-DEFAULT
test('WI-0047-10000000_TC-READ-ONLY-DEFAULT without --tools a write_file or edit_file call is not performed and the run ends with stopReason error', async () => {
  await withTemp(async (base) => {
    const current = join(base, 'current');
    await mkdir(current);
    await withFake([toolReply(['c1', 'write_file', { path: 'created.txt', content: 'x' }])], async () => {
      const result = await run(['agent', 'Write a file.'], current);
      await assert.rejects(stat(join(current, 'created.txt')), { code: 'ENOENT' });
      assert.notEqual(result.exitCode, 0);
      assert.equal(result.stdout, '');
      assert.equal((await document(result.stderr)).stopReason, 'error');
    });
    await writeFile(join(current, 'existing.txt'), 'before');
    await withFake([toolReply(['c1', 'edit_file', { path: 'existing.txt', oldText: 'before', newText: 'after' }])], async () => {
      const result = await run(['agent', 'Edit a file.'], current);
      assert.equal(await readFile(join(current, 'existing.txt'), 'utf8'), 'before');
      assert.notEqual(result.exitCode, 0);
      assert.equal(result.stdout, '');
      assert.equal((await document(result.stderr)).stopReason, 'error');
    });
  });
});

// SDLC-TEST-CASE: WI-0047-10000000_TC-SELECTED-TOOLS-WORKSPACE
test('WI-0047-10000000_TC-SELECTED-TOOLS-WORKSPACE --workspace and --tools read,write,list,edit offer exactly those tools and perform them in the workspace, not the current directory', async () => {
  await withTemp(async (base) => {
    const current = join(base, 'current');
    const workspace = join(base, 'workspace');
    await mkdir(current);
    await mkdir(workspace);
    const responses = [
      toolReply(['c1', 'write_file', { path: 'a.txt', content: 'one' }]),
      toolReply(['c2', 'edit_file', { path: 'a.txt', oldText: 'one', newText: 'two' }]),
      toolReply(['c3', 'read_file', { path: 'a.txt' }]),
      finalReply('done'),
    ];
    await withFake(responses, async (fake) => {
      const result = await run(['agent', 'Create and change a file.', '--workspace', workspace, '--tools', 'read,write,list,edit'], current);
      assert.equal(result.exitCode, 0, result.stderr);
      const invocations = await fake.invocations();
      assert.equal(invocations.length, 4);
      for (const invocation of invocations) assert.deepEqual(offeredTools(invocation), ['edit_file', 'list_directory', 'read_file', 'write_file']);
      assert.equal(await readFile(join(workspace, 'a.txt'), 'utf8'), 'two');
      await assert.rejects(stat(join(current, 'a.txt')), { code: 'ENOENT' });
      assert.match(toolMessage(invocations[1]!, 'c1') ?? '', /"bytes":3/u);
      assert.match(toolMessage(invocations[2]!, 'c2') ?? '', /"bytes":3/u);
      assert.match(toolMessage(invocations[3]!, 'c3') ?? '', /"content":"two"/u);
    });
  });
});

// SDLC-TEST-CASE: WI-0047-10000000_TC-SYSTEM-PROMPT
test('WI-0047-10000000_TC-SYSTEM-PROMPT the content of the --system file is the system prompt of every provider call', async () => {
  await withTemp(async (base) => {
    const system = 'You are a terse agent.\nAnswer in one word.';
    const file = join(base, 'system.txt');
    await writeFile(file, system);
    await withFake([toolReply(['c1', 'list_directory', { path: '.' }]), finalReply('ok')], async (fake) => {
      const result = await run(['agent', 'Look around.', '--system', file], base);
      assert.equal(result.exitCode, 0, result.stderr);
      const invocations = await fake.invocations();
      assert.equal(invocations.length, 2);
      for (const invocation of invocations) assert.equal(flagValue(invocation, '--system-prompt'), system);
    });
  });
});

// SDLC-TEST-CASE: WI-0047-10000000_TC-USAGE-ERRORS
test('WI-0047-10000000_TC-USAGE-ERRORS a missing prompt and invalid --tools, --max-rounds, --workspace and --system values exit 2 without a provider call', async () => {
  await withTemp(async (base) => {
    const file = join(base, 'regular.txt');
    await writeFile(file, 'not a directory');
    const invalid: readonly (readonly string[])[] = [
      ['agent'],
      ['agent', 'Task.', '--tools', 'read,delete'],
      ['agent', 'Task.', '--max-rounds', '0'],
      ['agent', 'Task.', '--max-rounds', '-1'],
      ['agent', 'Task.', '--max-rounds', '1.5'],
      ['agent', 'Task.', '--max-rounds', 'x'],
      ['agent', 'Task.', '--workspace', join(base, 'missing')],
      ['agent', 'Task.', '--workspace', file],
      ['agent', 'Task.', '--system', join(base, 'missing.txt')],
    ];
    await withFake([finalReply('never asked')], async (fake) => {
      for (const args of invalid) {
        const result = await run(args, base);
        assert.equal(result.exitCode, 2, args.join(' '));
        assert.equal(result.stdout, '', args.join(' '));
        const error = JSON.parse(result.stderr) as { status: string; errors: { message: string }[] };
        assert.equal(error.status, 'input_invalid', args.join(' '));
      }
      assert.deepEqual(await fake.invocations(), []);
    });
  });
});

// SDLC-TEST-CASE: WI-0047-10000000_TC-RUN-ALLOW-COMMAND
test('WI-0047-10000000_TC-RUN-ALLOW-COMMAND run requires --allow-command, and only the given executable runs in the workspace', async () => {
  await withTemp(async (base) => {
    const workspace = join(base, 'workspace');
    const elsewhere = join(base, 'elsewhere');
    await mkdir(workspace);
    await mkdir(elsewhere);
    const marker = join(elsewhere, 'marker');
    const script = join(elsewhere, 'other.sh');
    await writeFile(script, `#!/bin/sh\ntouch '${marker}'\n`);
    await chmod(script, 0o755);

    await withFake([finalReply('never asked')], async (fake) => {
      const refused = await run(['agent', 'Run something.', '--workspace', workspace, '--tools', 'read,run'], base);
      assert.equal(refused.exitCode, 2);
      assert.equal(refused.stdout, '');
      assert.equal((JSON.parse(refused.stderr) as { status: string }).status, 'input_invalid');
      assert.deepEqual(await fake.invocations(), []);
    });

    const responses = [
      toolReply(['c1', 'run_command', { argv: [process.execPath, '-e', 'process.stdout.write(process.cwd())'] }]),
      toolReply(['c2', 'run_command', { argv: [script] }]),
      finalReply('done'),
    ];
    await withFake(responses, async (fake) => {
      const result = await run(['agent', 'Run commands.', '--workspace', workspace, '--tools', 'run', '--allow-command', process.execPath], base);
      assert.equal(result.exitCode, 0, result.stderr);
      const invocations = await fake.invocations();
      assert.equal(invocations.length, 3);
      assert.ok(JSON.stringify(JSON.parse(toolMessage(invocations[1]!, 'c1')!)).includes(JSON.stringify(workspace).slice(1, -1)), 'the allowed command ran in the workspace');
      await assert.rejects(stat(marker), { code: 'ENOENT' });
      assert.match(toolMessage(invocations[2]!, 'c2') ?? '', /^\{"error":/u);
    });
  });
});

// SDLC-TEST-CASE: WI-0047-10000000_TC-FINAL-ANSWER
test('WI-0047-10000000_TC-FINAL-ANSWER a final answer ends the run with exit 0: raw prints the answer, full prints the agent-run document', async () => {
  await withTemp(async (base) => {
    const responses = [toolReply(['c1', 'list_directory', { path: '.' }]), finalReply('the answer')];
    await withFake(responses, async (fake) => {
      const result = await run(['agent', 'Look around.'], base);
      assert.equal(result.exitCode, 0);
      assert.equal(result.stdout, 'the answer');
      assert.equal(result.stderr, '');
      assert.equal((await fake.invocations()).length, 2);
    });
    await withFake(responses, async (fake) => {
      const result = await run(['agent', 'Look around.', '--format=full'], base);
      assert.equal(result.exitCode, 0);
      assert.equal(result.stderr, '');
      assert.equal((await fake.invocations()).length, 2);
      const printed = await document(result.stdout);
      assert.equal(printed.stopReason, 'final_answer');
      assert.equal(printed.rounds, 2);
      assert.equal(printed.toolCalls, 1);
      assert.equal(printed.output, 'the answer');
      assert.deepEqual(printed.errors, []);
    });
  });
});

// SDLC-TEST-CASE: WI-0047-10000000_TC-MAX-ROUNDS
test('WI-0047-10000000_TC-MAX-ROUNDS --max-rounds 2 stops after exactly two provider calls, performs the last round\'s tool calls, and reports max_rounds with a non-zero exit', async () => {
  for (const format of ['--format=full', '--format=raw']) {
    await withTemp(async (base) => {
      const workspace = join(base, 'workspace');
      await mkdir(workspace);
      const responses = [
        toolReply(['c1', 'write_file', { path: 'one.txt', content: '1' }]),
        toolReply(['c2', 'write_file', { path: 'two.txt', content: '2' }]),
        finalReply('too late'),
      ];
      await withFake(responses, async (fake) => {
        const result = await run(['agent', 'Write files.', '--workspace', workspace, '--tools', 'read,write,list', '--max-rounds', '2', format], base);
        assert.equal((await fake.invocations()).length, 2, format);
        assert.equal(await readFile(join(workspace, 'one.txt'), 'utf8'), '1');
        assert.equal(await readFile(join(workspace, 'two.txt'), 'utf8'), '2');
        assert.notEqual(result.exitCode, 0, format);
        assert.equal(result.stdout, '', format);
        const printed = await document(result.stderr);
        assert.equal(printed.stopReason, 'max_rounds');
        assert.equal(printed.rounds, 2);
        assert.equal(printed.toolCalls, 2);
        assert.equal(printed.output, null);
      });
    });
  }
});

// SDLC-TEST-CASE: WI-0047-10000000_TC-DEFAULT-MAX-ROUNDS
test('WI-0047-10000000_TC-DEFAULT-MAX-ROUNDS without --max-rounds the loop makes exactly 20 provider calls before reporting max_rounds', async () => {
  await withTemp(async (base) => {
    await withFake([toolReply(['c1', 'list_directory', { path: '.' }])], async (fake) => {
      const result = await run(['agent', 'Never finish.', '--format=full'], base);
      assert.equal((await fake.invocations()).length, 20);
      assert.notEqual(result.exitCode, 0);
      assert.equal(result.stdout, '');
      const printed = await document(result.stderr);
      assert.equal(printed.stopReason, 'max_rounds');
      assert.equal(printed.rounds, 20);
      assert.equal(printed.toolCalls, 20);
    });
  });
});

// SDLC-TEST-CASE: WI-0047-10000000_TC-PROVIDER-FAILURE
test('WI-0047-10000000_TC-PROVIDER-FAILURE a failing provider call ends the run with stopReason error and a non-zero exit', async () => {
  await withTemp(async (base) => {
    for (const args of [['agent', 'Fail.', '--format=full'], ['agent', 'Fail.']]) {
      await withFake([failingReply], async () => {
        const result = await run(args, base);
        assert.notEqual(result.exitCode, 0, args.join(' '));
        assert.equal(result.stdout, '', args.join(' '));
        const printed = await document(result.stderr);
        assert.equal(printed.stopReason, 'error');
        assert.equal(printed.output, null);
        assert.ok(printed.errors.length > 0);
      });
    }
  });
});

// SDLC-TEST-CASE: WI-0047-10000000_TC-AGENT-RUN-SCHEMA
test('WI-0047-10000000_TC-AGENT-RUN-SCHEMA agent-run/v1 is closed, its examples validate, and two runs print different runIds', async () => {
  const schema = await agentRunSchema() as { $id: string; examples: AgentRunDocument[]; 'x-negativeExamples': { name: string; data: unknown }[] };
  assert.equal(schema.$id, AGENT_RUN_ID);
  const validate = await agentRunValidator();
  assert.ok(schema.examples.length >= 3);
  for (const example of schema.examples) assert.equal(validate(example), true, JSON.stringify(validate.errors));
  for (const negative of schema['x-negativeExamples']) assert.equal(validate(negative.data), false, negative.name);

  const valid = schema.examples[0]!;
  for (const member of ['schema', 'runId', 'stopReason', 'rounds', 'toolCalls', 'output', 'errors']) {
    const { [member as keyof AgentRunDocument]: _removed, ...without } = valid;
    assert.equal(validate(without), false, `${member} is required`);
  }
  assert.equal(validate({ ...valid, extra: true }), false);
  assert.equal(validate({ ...valid, stopReason: 'success' }), false);
  assert.equal(validate({ ...valid, runId: '' }), false);

  await withTemp(async (base) => {
    const ids: string[] = [];
    for (let index = 0; index < 2; index += 1) {
      await withFake([finalReply('answer')], async () => {
        const result = await run(['agent', 'Answer.', '--format=full'], base);
        assert.equal(result.exitCode, 0, result.stderr);
        const printed = await document(result.stdout);
        assert.notEqual(printed.runId, '');
        ids.push(printed.runId);
      });
    }
    assert.notEqual(ids[0], ids[1]);
  });
});

// SDLC-TEST-CASE: WI-0047-10000000_TC-HELP
test('WI-0047-10000000_TC-HELP llm agent -h and --help document the options without a provider call, and llm -h lists the command', async () => {
  await withTemp(async (base) => {
    await withFake([finalReply('never asked')], async (fake) => {
      for (const flag of ['-h', '--help']) {
        const result = await run(['agent', flag], base);
        assert.equal(result.exitCode, 0, flag);
        assert.equal(result.stderr, '', flag);
        for (const expected of ['--workspace', '--tools', '--allow-command', '--system', '--max-rounds', '--format', 'read,list', '20']) {
          assert.ok(result.stdout.includes(expected), `${flag}: ${expected}`);
        }
      }
      const root = await run(['-h'], base);
      assert.equal(root.exitCode, 0);
      assert.ok(root.stdout.split('\n').some((line) => line.trim().startsWith('llm agent <prompt>')));
      assert.deepEqual(await fake.invocations(), []);
    });
  });
});

// SDLC-TEST-CASE: WI-0047-10000000_TC-DOCUMENTATION
test('WI-0047-10000000_TC-DOCUMENTATION README.md and SKILL.md each describe llm agent, its options, defaults, stop reasons and document', async () => {
  for (const name of ['README.md', 'SKILL.md']) {
    const text = await readFile(join(repositoryRoot, name), 'utf8');
    for (const expected of ['llm agent', '--workspace', '--tools', 'read,list', '--allow-command', '--system', '--max-rounds', 'final_answer', 'max_rounds', 'agent-run/v1', 'runId']) {
      assert.ok(text.includes(expected), `${name} names ${expected}`);
    }
  }
});
