import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { parseAgentDefinition } from '../src/agent-definition.js';
import { main } from '../src/cli.js';
import { RunStoreFactory } from '../src/run-store.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE = resolve(repositoryRoot, 'tests/fixtures/fake-claude.mjs');
const AGENT_DEFINITION_SCHEMA_ID = 'https://schemas.handschuh.dev/llm/agent-definition/v1';

// ---------------------------------------------------------------------------------------------
// Helpers only this file uses: the fake claude CLI, temporary directories and `main` driven in-process.
// ---------------------------------------------------------------------------------------------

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

/** FIX-FAKE-CLAUDE: replies come one per invocation, in order, and the last one repeats. */
async function withFake<T>(responses: readonly FakeResponse[], operation: (fake: Fake) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'llm-named-agents-fake-'));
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

/** The temporary places of one test: the current directory, the configuration, two agent directories, the run-store root and a directory of commands. */
interface Fixture {
  readonly base: string;
  readonly current: string;
  readonly configuration: string;
  readonly d1: string;
  readonly d2: string;
  readonly runStoreRoot: string;
  readonly commands: string;
}

/** FIX-TEMP-DIRS: a temporary base directory with the places of a fixture, removed afterwards. */
async function withFixture<T>(operation: (fixture: Fixture) => Promise<T>): Promise<T> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'llm-named-agents-')));
  const fixture: Fixture = {
    base,
    current: join(base, 'current'),
    configuration: join(base, 'configuration'),
    d1: join(base, 'agents-1'),
    d2: join(base, 'agents-2'),
    runStoreRoot: join(base, 'runs'),
    commands: join(base, 'commands'),
  };
  try {
    for (const directory of [fixture.current, fixture.configuration, fixture.d1, fixture.d2, fixture.commands]) await mkdir(directory);
    return await operation(fixture);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

/** FIX-AGENT-CONFIG: writes the config.json of the fixture. */
async function configure(fixture: Fixture, configuration: Record<string, unknown>): Promise<void> {
  await writeFile(join(fixture.configuration, 'config.json'), JSON.stringify(configuration));
}

/** FIX-AGENT-DEFINITIONS: writes `<directory>/<name>/agent.md`. */
async function defineAgent(directory: string, name: string, text: string): Promise<void> {
  await mkdir(join(directory, name), { recursive: true });
  await writeFile(join(directory, name, 'agent.md'), text);
}

/** A valid definition in the block form of YAML; `extra` is more front-matter lines. */
function definitionText(prompt: string, options: { readonly description?: string; readonly tools?: readonly string[]; readonly allow?: readonly string[]; readonly maxRounds?: number; readonly extra?: readonly string[] } = {}): string {
  const tools = options.tools ?? ['read', 'list'];
  const allow = options.allow ?? [];
  return [
    '---',
    `description: ${options.description ?? 'An agent for the tests.'}`,
    'tools:',
    ...tools.map((tool) => `  - ${tool}`),
    allow.length === 0 ? 'allowCommands: []' : `allowCommands: [${allow.join(', ')}]`,
    `maxRounds: ${options.maxRounds ?? 5}`,
    ...(options.extra ?? []),
    '---',
    '',
    prompt,
    '',
  ].join('\n');
}

/** FIX-AGENT-DEFINITIONS: the valid definition texts the tests run. The schema test validates every one of them. */
const DEFINITIONS = {
  a: definitionText('SYSTEM-A'),
  b: definitionText('SYSTEM-B'),
  twinOne: definitionText('SYSTEM-ONE'),
  twinTwo: definitionText('SYSTEM-TWO'),
  tuned: definitionText('Tuned.', { extra: ['model: model-from-definition', 'thinking: low'] }),
  elsewhere: definitionText('Elsewhere.', { extra: ['provider: no-such-provider'] }),
  reviewer: definitionText('Review.'),
  alpha: definitionText('Prompt A.', { description: 'Description of agent alpha' }),
  charlieOne: definitionText('Prompt C one.', { description: 'Description of agent charlie in the first directory' }),
  charlieTwo: definitionText('Prompt C two.', { description: 'Description of agent charlie in the second directory' }),
  bravo: definitionText('Prompt B.', { description: 'Description of agent bravo' }),
} as const;

/** FIX-WORKER-DEFINITION: the agent `worker` with the tools read, list and run, the allowlist [X], two rounds and the system prompt SYSTEM-S. */
const workerDefinition = (x: string): string => definitionText('SYSTEM-S', { tools: ['read', 'list', 'run'], allow: [x], maxRounds: 2 });

/** An executable that creates `marker`, so that a file shows it ran. */
async function markerCommand(fixture: Fixture, name: string): Promise<{ readonly path: string; readonly marker: string }> {
  const path = join(fixture.commands, name);
  const marker = join(fixture.commands, `${name}.marker`);
  await writeFile(path, `#!/bin/sh\ntouch '${marker}'\n`);
  await chmod(path, 0o755);
  return { path, marker };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Run `llm` in the fixture's current directory with HOME, the configuration and the run-store root in the fixture, and capture what it prints. */
async function run(args: readonly string[], fixture: Fixture, options: { readonly runStoreRoot?: string } = {}): Promise<Captured> {
  let stdout = '';
  let stderr = '';
  const originalStdout = process.stdout.write.bind(process.stdout);
  const originalStderr = process.stderr.write.bind(process.stderr);
  const originalLog = console.log;
  const originalDirectory = process.cwd();
  const overrides: Record<string, string | undefined> = {
    HOME: fixture.base,
    LLM_CONFIG: fixture.configuration,
    LLM_RUN_STORE: 'jsonl',
    LLM_RUN_STORE_ROOT: options.runStoreRoot ?? fixture.runStoreRoot,
    LLM_CHAT_ID: undefined,
  };
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  process.chdir(fixture.current);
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

/** One configuration_error JSON object on stderr, nothing on stdout, and no provider call. */
async function assertConfigurationError(result: Captured, fake: Fake, label: string): Promise<{ readonly message: string }> {
  assert.equal(result.exitCode, 1, `${label}: ${result.stderr}`);
  assert.equal(result.stdout, '', label);
  const printed = JSON.parse(result.stderr) as { status: string; errors: { code: string; phase: string; message: string }[] };
  assert.equal(printed.status, 'configuration_error', label);
  assert.equal(printed.errors.length, 1, label);
  assert.equal(printed.errors[0]!.code, 'CONFIGURATION_INVALID', label);
  assert.equal(printed.errors[0]!.phase, 'configuration', label);
  assert.deepEqual(await fake.invocations(), [], `${label}: no provider call`);
  return { message: printed.errors[0]!.message };
}

async function compileSchema(path: string): Promise<ReturnType<Ajv2020['compile']>> {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  return ajv.compile(JSON.parse(await readFile(join(repositoryRoot, path), 'utf8')) as Record<string, unknown>);
}

/** The records of a run-store root, each validated against the run-record version it names (run-record/v1 or run-record/v4) and as the store reads it. */
async function recordsOf(root: string): Promise<Record<string, unknown>[]> {
  const validators = new Map<string, Awaited<ReturnType<typeof compileSchema>>>([
    ['https://schemas.handschuh.dev/llm/run-record/v1', await compileSchema('schemas/run-record/v1/run-record.schema.json')],
    ['https://schemas.handschuh.dev/llm/run-record/v4', await compileSchema('schemas/run-record/v4/run-record.schema.json')],
    ['https://schemas.handschuh.dev/llm/run-record/v5', await compileSchema('schemas/run-record/v5/run-record.schema.json')],
  ]);
  const records: Record<string, unknown>[] = [];
  for await (const entry of RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: root }).iterate()) {
    assert.ok('record' in entry, `a valid record: ${JSON.stringify(entry)}`);
    const validate = validators.get((entry.record as unknown as { schema: string }).schema);
    assert.ok(validate, `a record of run-record/v1 or run-record/v4: ${JSON.stringify(entry.record)}`);
    assert.equal(validate(entry.record), true, JSON.stringify(validate.errors));
    records.push(entry.record as unknown as Record<string, unknown>);
  }
  return records;
}

// ---------------------------------------------------------------------------------------------
// WI-0048_REQ_001: resolution of agentDirectories.
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0048-10000000_TC-DIRECTORY-RESOLUTION
test('WI-0048-10000000_TC-DIRECTORY-RESOLUTION an agent is loaded from whichever configured agent directory defines it', async () => {
  await withFixture(async (fixture) => {
    await configure(fixture, { agentDirectories: [fixture.d1, fixture.d2] });
    await defineAgent(fixture.d1, 'a', DEFINITIONS.a);
    await defineAgent(fixture.d2, 'b', DEFINITIONS.b);
    await withFake([finalReply('done')], async (fake) => {
      assert.equal((await run(['agent', '--agent', 'a', 'Do it.'], fixture)).exitCode, 0);
      assert.equal((await run(['agent', '--agent=b', 'Do it.'], fixture)).exitCode, 0);
      const [first, second] = await fake.invocations();
      assert.equal((await fake.invocations()).length, 2);
      assert.ok(flagValue(first!, '--system-prompt')!.includes('SYSTEM-A'));
      assert.ok(!flagValue(first!, '--system-prompt')!.includes('SYSTEM-B'));
      assert.ok(flagValue(second!, '--system-prompt')!.includes('SYSTEM-B'));
      assert.ok(!flagValue(second!, '--system-prompt')!.includes('SYSTEM-A'));
    });
  });
});

// SDLC-TEST-CASE: WI-0048-10000000_TC-AMBIGUOUS-NAME
test('WI-0048-10000000_TC-AMBIGUOUS-NAME a name defined in two configured directories fails with a configuration_error naming both', async () => {
  await withFixture(async (fixture) => {
    await configure(fixture, { agentDirectories: [fixture.d1, fixture.d2] });
    await defineAgent(fixture.d1, 'twin', DEFINITIONS.twinOne);
    await defineAgent(fixture.d2, 'twin', DEFINITIONS.twinTwo);
    await withFake([finalReply('never asked')], async (fake) => {
      const result = await run(['agent', '--agent', 'twin', 'Do it.'], fixture);
      const { message } = await assertConfigurationError(result, fake, 'ambiguous name');
      assert.ok(message.includes(fixture.d1), message);
      assert.ok(message.includes(fixture.d2), message);
    });
  });
});

// SDLC-TEST-CASE: WI-0048-10000000_TC-CONFIGURATION-FAILURES
test('WI-0048-10000000_TC-CONFIGURATION-FAILURES an unknown name, no agentDirectories and a relative agentDirectories entry each fail with a configuration_error', async () => {
  await withFixture(async (fixture) => {
    await defineAgent(fixture.d1, 'a', DEFINITIONS.a);
    await withFake([finalReply('never asked')], async (fake) => {
      await configure(fixture, { agentDirectories: [fixture.d1] });
      await assertConfigurationError(await run(['agent', '--agent', 'missing', 'Do it.'], fixture), fake, 'unknown name');
      await assertConfigurationError(await run(['agent', '--agent', '../a', 'Do it.'], fixture), fake, 'a name that is not a child directory name');

      await configure(fixture, { requestDirectories: [fixture.d1] });
      await assertConfigurationError(await run(['agent', '--agent', 'a', 'Do it.'], fixture), fake, 'no agentDirectories');

      // The directory is reached from the current directory by a relative path.
      await configure(fixture, { agentDirectories: ['../agents-1'] });
      await assertConfigurationError(await run(['agent', '--agent', 'a', 'Do it.'], fixture), fake, 'relative entry');
    });
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0048_REQ_002: the definition format and its published schema.
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0048-10000000_TC-DEFINITION-SCHEMA
test('WI-0048-10000000_TC-DEFINITION-SCHEMA agent-definition/v1 accepts its examples and the definitions the tests run, and rejects the five altered front matters', async () => {
  const schema = JSON.parse(await readFile(join(repositoryRoot, 'schemas/agent-definition/v1/agent-definition.schema.json'), 'utf8')) as { $id: string; examples?: unknown[] };
  const validate = await compileSchema('schemas/agent-definition/v1/agent-definition.schema.json');
  assert.equal(schema.$id, AGENT_DEFINITION_SCHEMA_ID);
  assert.ok(Array.isArray(schema.examples) && schema.examples.length >= 1, 'the schema has an example');
  for (const example of schema.examples!) assert.equal(validate(example), true, JSON.stringify(validate.errors));

  // Every valid definition the tests of this file run, and the forms of YAML the loader accepts.
  const forms = [
    definitionText('Block lists.', { tools: ['read', 'list', 'run'], allow: ['npm'], extra: ['provider: claude', 'model: "quoted: model"', "thinking: 'high'"] }),
    ['---', '# a comment', 'description: "Quoted, with a # and a \\"quote\\"."', 'tools: [read, \'write\', "edit"]  # flow list', 'allowCommands:', '- git', '- npm', 'maxRounds: 12', '---', 'Prompt.'].join('\n'),
  ];
  const parsedOnes = [...Object.values(DEFINITIONS), workerDefinition('/example/x'), ...forms].map((text) => parseAgentDefinition(text, 'a test definition').frontMatter);
  for (const frontMatter of parsedOnes) assert.equal(validate(frontMatter), true, JSON.stringify(validate.errors));

  const valid = { description: 'An agent.', tools: ['read', 'run'], allowCommands: ['npm'], maxRounds: 3 };
  assert.equal(validate(valid), true);
  const { description: _description, ...withoutDescription } = valid;
  const altered: Record<string, unknown> = {
    'without description': withoutDescription,
    'with a member the schema does not define': { ...valid, color: 'red' },
    'with a tool outside the five': { ...valid, tools: ['read', 'delete'] },
    'with maxRounds 0': { ...valid, maxRounds: 0 },
    'with run and an empty allowCommands': { ...valid, allowCommands: [] },
  };
  for (const [label, document] of Object.entries(altered)) assert.equal(validate(document), false, label);
});

// SDLC-TEST-CASE: WI-0048-10000000_TC-INVALID-DEFINITION
test('WI-0048-10000000_TC-INVALID-DEFINITION a definition without front matter, without maxRounds or with an unknown member fails with a configuration_error', async () => {
  await withFixture(async (fixture) => {
    await configure(fixture, { agentDirectories: [fixture.d1] });
    await defineAgent(fixture.d1, 'plain', 'Only a system prompt, no front matter.\n');
    await defineAgent(fixture.d1, 'nolimit', ['---', 'description: No limit.', 'tools: [read]', 'allowCommands: []', '---', 'Prompt.', ''].join('\n'));
    await defineAgent(fixture.d1, 'extra', definitionText('Prompt.', { extra: ['color: red'] }));
    await withFake([finalReply('never asked')], async (fake) => {
      for (const name of ['plain', 'nolimit', 'extra']) {
        const { message } = await assertConfigurationError(await run(['agent', '--agent', name, 'Do it.'], fixture), fake, name);
        assert.ok(message.includes(join(fixture.d1, name, 'agent.md')), `${name}: the message names the definition file: ${message}`);
      }
    });
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0048_REQ_003: the definition supplies the options, the command line overrides them.
// ---------------------------------------------------------------------------------------------


// SDLC-TEST-CASE: WI-0048-10000000_TC-DEFINITION-SUPPLIES-OPTIONS
test('WI-0048-10000000_TC-DEFINITION-SUPPLIES-OPTIONS the definition supplies the tools, the allowlist, the round limit and the system prompt', async () => {
  await withFixture(async (fixture) => {
    const x = await markerCommand(fixture, 'x');
    const z = await markerCommand(fixture, 'z');
    await configure(fixture, { agentDirectories: [fixture.d1] });
    await defineAgent(fixture.d1, 'worker', workerDefinition(x.path));
    await withFake([toolReply(['c1', 'run_command', { argv: [x.path] }]), toolReply(['c2', 'run_command', { argv: [z.path] }])], async (fake) => {
      const result = await run(['agent', '--agent', 'worker', 'Do it.'], fixture);
      const invocations = await fake.invocations();
      assert.equal(invocations.length, 2);
      for (const invocation of invocations) {
        assert.deepEqual(offeredTools(invocation), ['list_directory', 'read_file', 'run_command']);
        assert.ok(flagValue(invocation, '--system-prompt')!.includes('SYSTEM-S'));
      }
      assert.equal(await exists(x.marker), true, 'the allowed command ran');
      assert.equal(await exists(z.marker), false, 'a command that is not in allowCommands did not run');
      assert.notEqual(result.exitCode, 0);
      const printed = JSON.parse(result.stderr) as { stopReason: string; rounds: number };
      assert.equal(printed.stopReason, 'max_rounds');
      assert.equal(printed.rounds, 2);
    });
  });
});

// SDLC-TEST-CASE: WI-0048-10000000_TC-DEFINITION-PROVIDER-SETTINGS
test('WI-0048-10000000_TC-DEFINITION-PROVIDER-SETTINGS the definition supplies the model, the thinking and the provider of every provider call', async () => {
  await withFixture(async (fixture) => {
    await configure(fixture, { agentDirectories: [fixture.d1] });
    await defineAgent(fixture.d1, 'tuned', DEFINITIONS.tuned);
    await defineAgent(fixture.d1, 'elsewhere', DEFINITIONS.elsewhere);
    await withFake([toolReply(['c1', 'list_directory', { path: '.' }]), finalReply('done')], async (fake) => {
      const result = await run(['agent', '--agent', 'tuned', 'Do it.'], fixture);
      assert.equal(result.exitCode, 0, result.stderr);
      const invocations = await fake.invocations();
      assert.equal(invocations.length, 2);
      for (const invocation of invocations) {
        assert.equal(flagValue(invocation, '--model'), 'model-from-definition');
        assert.equal(flagValue(invocation, '--effort'), 'low');
      }
    });
    await withFake([finalReply('never asked')], async (fake) => {
      const result = await run(['agent', '--agent', 'elsewhere', 'Do it.'], fixture);
      assert.notEqual(result.exitCode, 0);
      assert.ok(result.stderr.includes('no-such-provider'), result.stderr);
      assert.deepEqual(await fake.invocations(), []);
    });
  });
});

// SDLC-TEST-CASE: WI-0048-10000000_TC-COMMAND-LINE-OVERRIDES
test('WI-0048-10000000_TC-COMMAND-LINE-OVERRIDES --tools, --allow-command, --max-rounds and --system replace the definition\'s values', async () => {
  await withFixture(async (fixture) => {
    const x = await markerCommand(fixture, 'x');
    const y = await markerCommand(fixture, 'y');
    await configure(fixture, { agentDirectories: [fixture.d1] });
    await defineAgent(fixture.d1, 'worker', workerDefinition(x.path));
    const systemFile = join(fixture.base, 'system.txt');
    await writeFile(systemFile, 'SYSTEM-CLI');
    await withFake([toolReply(['c1', 'run_command', { argv: [y.path] }], ['c2', 'run_command', { argv: [x.path] }])], async (fake) => {
      const result = await run(['agent', '--agent', 'worker', 'Do it.', '--tools', 'read,run', '--allow-command', y.path, '--max-rounds', '1', '--system', systemFile], fixture);
      const invocations = await fake.invocations();
      assert.equal(invocations.length, 1);
      assert.deepEqual(offeredTools(invocations[0]!), ['read_file', 'run_command']);
      const systemPrompt = flagValue(invocations[0]!, '--system-prompt')!;
      assert.ok(systemPrompt.includes('SYSTEM-CLI'));
      assert.ok(!systemPrompt.includes('SYSTEM-S'));
      assert.equal(await exists(y.marker), true, 'the command of --allow-command ran');
      assert.equal(await exists(x.marker), false, 'the definition\'s allowlist was replaced, not merged');
      assert.notEqual(result.exitCode, 0);
      const printed = JSON.parse(result.stderr) as { stopReason: string; rounds: number };
      assert.equal(printed.stopReason, 'max_rounds');
      assert.equal(printed.rounds, 1);
    });
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0048_REQ_004: the agent listing of the help.
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0048-10000000_TC-HELP-LISTS-AGENTS
test('WI-0048-10000000_TC-HELP-LISTS-AGENTS llm agent -h lists the available agents with their descriptions, and not a duplicate or an invalid one', async () => {
  await withFixture(async (fixture) => {
    await configure(fixture, { agentDirectories: [fixture.d1, fixture.d2] });
    await defineAgent(fixture.d1, 'a', DEFINITIONS.alpha);
    await defineAgent(fixture.d1, 'c', DEFINITIONS.charlieOne);
    await defineAgent(fixture.d2, 'b', DEFINITIONS.bravo);
    await defineAgent(fixture.d2, 'c', DEFINITIONS.charlieTwo);
    await defineAgent(fixture.d1, 'd', ['---', 'description: Description of agent delta', 'tools: [read]', 'allowCommands: []', '---', 'Prompt D.', ''].join('\n'));
    await withFake([finalReply('never asked')], async (fake) => {
      for (const flag of ['-h', '--help']) {
        const result = await run(['agent', flag], fixture);
        assert.equal(result.exitCode, 0, flag);
        assert.equal(result.stderr, '', flag);
        assert.ok(result.stdout.includes('--agent'), flag);
        const lines = result.stdout.split('\n');
        assert.ok(lines.some((line) => /^\s+a\s+Description of agent alpha$/u.test(line)), `${flag}: a is listed with its description`);
        assert.ok(lines.some((line) => /^\s+b\s+Description of agent bravo$/u.test(line)), `${flag}: b is listed with its description`);
        assert.ok(!result.stdout.includes('Description of agent charlie'), `${flag}: the duplicate c is not described`);
        assert.ok(!result.stdout.includes('Description of agent delta'), `${flag}: the invalid d is not described`);
      }
      assert.deepEqual(await fake.invocations(), []);
    });
  });
});

// SDLC-TEST-CASE: WI-0048-10000000_TC-HELP-WITHOUT-CONFIGURATION
test('WI-0048-10000000_TC-HELP-WITHOUT-CONFIGURATION llm agent -h prints the usage and exits 0 without a config.json, without agentDirectories and with a relative entry', async () => {
  await withFixture(async (fixture) => {
    await withFake([finalReply('never asked')], async (fake) => {
      const states: readonly (readonly [string, Record<string, unknown> | undefined])[] = [
        ['no config.json', undefined],
        ['no agentDirectories', { requestDirectories: [fixture.d1] }],
        ['a relative entry', { agentDirectories: ['../agents-1'] }],
      ];
      for (const [label, configuration] of states) {
        if (configuration !== undefined) await configure(fixture, configuration);
        const result = await run(['agent', '-h'], fixture);
        assert.equal(result.exitCode, 0, `${label}: ${result.stderr}`);
        assert.equal(result.stderr, '', label);
        assert.ok(result.stdout.includes('llm agent <prompt>'), label);
        assert.ok(result.stdout.includes('No agents are available'), label);
      }
      assert.deepEqual(await fake.invocations(), []);
    });
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0048_REQ_005: the request name of the run records.
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0048-10000000_TC-RUN-RECORD-REQUEST-NAME
test('WI-0048-10000000_TC-RUN-RECORD-REQUEST-NAME every run record of a named agent run has the agent name as its request name, and a run without --agent has none', async () => {
  await withFixture(async (fixture) => {
    await configure(fixture, { agentDirectories: [fixture.d1] });
    await defineAgent(fixture.d1, 'reviewer', DEFINITIONS.reviewer);
    const replies = [toolReply(['c1', 'list_directory', { path: '.' }]), finalReply('reviewed')];
    const unnamedRoot = join(fixture.base, 'runs-without-agent');
    await withFake(replies, async () => {
      const named = await run(['agent', '--agent', 'reviewer', 'Review it.'], fixture);
      assert.equal(named.exitCode, 0, named.stderr);
    });
    await withFake(replies, async () => {
      const unnamed = await run(['agent', 'Review it.'], fixture, { runStoreRoot: unnamedRoot });
      assert.equal(unnamed.exitCode, 0, unnamed.stderr);
    });
    const namedRecords = await recordsOf(fixture.runStoreRoot);
    assert.ok(namedRecords.length >= 1, 'a named run appends records');
    for (const record of namedRecords) assert.equal(record.requestName, 'reviewer');
    const unnamedRecords = await recordsOf(unnamedRoot);
    assert.ok(unnamedRecords.length >= 1, 'a run without --agent appends records');
    for (const record of unnamedRecords) assert.equal('requestName' in record, false);
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0048_REQ_006: documentation.
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0048-10000000_TC-DOCUMENTATION
test('WI-0048-10000000_TC-DOCUMENTATION README.md and SKILL.md each describe llm agent --agent, the definition, the schema and the request name', async () => {
  for (const name of ['README.md', 'SKILL.md']) {
    const text = await readFile(join(repositoryRoot, name), 'utf8');
    for (const expected of ['--agent', 'agentDirectories', 'agent.md', 'description', 'allowCommands', 'maxRounds', 'thinking', 'schemas/agent-definition/v1/agent-definition.schema.json', 'configuration_error', 'requestName']) {
      assert.ok(text.includes(expected), `${name} names ${expected}`);
    }
  }
});
