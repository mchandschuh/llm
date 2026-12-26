// Caller schemas that compile as asynchronous (WI-0091). Ajv turns a schema with a truthy `$async` into a validator
// that returns a promise, which reads as "valid", so every kind of caller schema refuses it as an unusable one. Every
// case is provider-free: scripted providers (llm/testing) and in-memory run stores, and `main` with the fake claude CLI
// and a temporary run store, all inside temporary directories that are also HOME.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.js';
import { complete, completeRequest, LlmFailure, runAgent } from '../src/index.js';
import type { LlmResponse, ToolInvoker } from '../src/index.js';
import { RunStoreFactory } from '../src/run-store.js';
import { createMemoryRunStore, createScriptedProvider, type ScriptedProvider } from '../src/testing.js';

const FAKE = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/fake-claude.mjs');
const EVAL_CASE_ID = 'https://schemas.handschuh.dev/llm/eval-case/v1';
const VARIANTS_ID = 'https://schemas.handschuh.dev/llm/request-variants/v1';
const REQUEST_ID = 'https://schemas.handschuh.dev/llm/request/v1';
const SETTINGS = { provider: 'fake', model: 'test/model' } as const;

// ---------------------------------------------------------------------------------------------
// Helpers only this file uses.
// ---------------------------------------------------------------------------------------------

type Json = Record<string, unknown>;

async function withEnvironment<T>(values: Readonly<Record<string, string | undefined>>, operation: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  const apply = (entries: Readonly<Record<string, string | undefined>>): void => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(values);
  try {
    return await operation();
  } finally {
    apply(previous);
  }
}

/** A temporary directory that is HOME and holds the configuration and every store, removed afterwards. */
async function withPlaces<T>(operation: (base: string) => Promise<T>, configuration: (base: string) => Json = () => ({})): Promise<T> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'llm-async-schema-')));
  try {
    await writeFile(join(base, 'config.json'), JSON.stringify(configuration(base)));
    return await withEnvironment({
      HOME: base,
      LLM_CONFIG: base,
      LLM_RUN_STORE: 'jsonl',
      LLM_RUN_STORE_ROOT: join(base, 'runs'),
      LLM_CHAT_SESSION_STORE: 'tempFile',
      LLM_CHAT_SESSION_ROOT: join(base, 'sessions'),
      LLM_CHAT_ID: undefined,
    }, () => operation(base));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

/** Writes `<directory>/<file>` for every file; a string is written as is, anything else as JSON. */
async function writeFiles(directory: string, files: Readonly<Record<string, string | Json>>): Promise<void> {
  await mkdir(directory, { recursive: true });
  for (const [file, content] of Object.entries(files)) await writeFile(join(directory, file), typeof content === 'string' ? content : JSON.stringify(content));
}

async function rejection(operation: () => Promise<unknown>, label: string): Promise<LlmFailure> {
  try {
    await operation();
  } catch (error) {
    assert.ok(error instanceof LlmFailure, `${label}: ${String(error)}`);
    return error;
  }
  return assert.fail(`${label}: the call must reject`);
}

/** What a refusal shows: the status, the code and phase of every error and the number of provider requests. */
function outcome(response: LlmResponse, provider: ScriptedProvider): Json {
  return { status: response.status, errors: response.errors.map(({ code, phase }) => ({ code, phase })), requests: provider.requests.length };
}

// ---------------------------------------------------------------------------------------------
// WI-0091_REQ_001: an asynchronous schema is unusable
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0091-10000000_TC-ASYNC-OUTPUT-AND-TASK
test('WI-0091-10000000_TC-ASYNC-OUTPUT-AND-TASK complete refuses an asynchronous output or task schema before the provider', async () => {
  await withPlaces(async () => {
    const actual: Json[] = [];
    const expected: Json[] = [];
    for (const member of ['outputSchema', 'taskSchema'] as const) {
      for (const asynchronous of [true, 1]) {
        for (const tools of [false, true]) {
          const label = `${member}, $async ${asynchronous}, ${tools ? 'tool-capable' : 'ordinary'} path`;
          // Neither the answer nor the task satisfies the schema, were it validated.
          const provider = createScriptedProvider([{ content: '"not an object"' }]);
          const request = {
            schema: REQUEST_ID,
            ...SETTINGS,
            task: member === 'taskSchema' ? { a: 1 } : 'Answer.',
            [member]: { $async: asynchronous, type: member === 'taskSchema' ? 'string' : 'object' },
            maxIterations: 1,
            ...(tools ? { toolOptions: { tools: [] } } : {}),
          };
          const response = await complete(request, { provider, runStore: createMemoryRunStore() });
          actual.push({ label, ...outcome(response, provider) });
          expected.push({ label, status: 'configuration_error', errors: [{ code: 'CONFIGURATION_INVALID', phase: 'configuration' }], requests: 0 });
        }
      }
    }
    assert.equal(actual.length, 8);
    assert.deepEqual(actual, expected);
  });
});

// SDLC-TEST-CASE: WI-0091-10000000_TC-ASYNC-TOOL-INPUT
test('WI-0091-10000000_TC-ASYNC-TOOL-INPUT a tool with an asynchronous input schema never runs', async () => {
  await withPlaces(async () => {
    const provider = createScriptedProvider([
      { decision: 'continue', toolCalls: [[{ id: 'c1', name: 'lookup', arguments: { a: 1 } }]] },
      { content: 'Done.' },
    ]);
    let invocations = 0;
    const toolInvoker: ToolInvoker = { async invoke() { invocations += 1; return {}; } };
    const inputSchema = JSON.stringify({ $async: true, type: 'object', required: ['b'] });
    const request = { schema: REQUEST_ID, ...SETTINGS, task: 'Look it up.', toolOptions: { autoInvoke: true, tools: [{ name: 'lookup', description: 'Look one record up.', inputSchema }] } };
    const response = await complete(request, { provider, toolInvoker, runStore: createMemoryRunStore() });
    assert.equal(invocations, 0);
    assert.deepEqual(outcome(response, provider), { status: 'provider_error', errors: [{ code: 'TOOL_SCHEMA_INVALID', phase: 'request' }], requests: 0 });
  });
});

// SDLC-TEST-CASE: WI-0091-10000000_TC-ASYNC-BUNDLE-SCHEMAS
test('WI-0091-10000000_TC-ASYNC-BUNDLE-SCHEMAS every schema file of a request bundle refuses an asynchronous schema', async () => {
  const object = { type: 'object' };
  const prompted = { 'report.prompt.md': 'Report.' };
  // One entry per schema file: the variant to ask with, the files of a runnable bundle for a given schema, and the asset the refusal names.
  const bundles: readonly (readonly [string, string | undefined, (schema: Json) => Readonly<Record<string, string | Json>>, string])[] = [
    ['taskSchema.json', undefined, (schema) => ({ 'report.task.json': {}, 'report.taskSchema.json': schema }), 'task schema'],
    ['parameters.schema.json', undefined, (schema) => ({ ...prompted, 'report.parameters.schema.json': schema }), 'parameters schema'],
    ['outputSchema.json', undefined, (schema) => ({ ...prompted, 'report.outputSchema.json': schema }), 'output schema'],
    ['outputSchemaFile', 'alt', (schema) => ({
      ...prompted,
      'report.variants.json': { schema: VARIANTS_ID, default: 'base', variants: { base: {}, alt: { outputSchemaFile: 'report.alt.outputSchema.json' } } },
      'report.alt.outputSchema.json': schema,
    }), "outputSchemaFile 'report.alt.outputSchema.json' of variant 'alt'"],
  ];
  for (const [label, variant, files, asset] of bundles) {
    await withPlaces(async (base) => {
      const requestsDirectory = join(base, 'requests');
      const call = async (schema: Json, provider: ScriptedProvider) => {
        await writeFiles(join(requestsDirectory, 'report'), files(schema));
        return completeRequest({ requestName: 'report', requestsDirectory, settings: SETTINGS, provider, runStore: createMemoryRunStore(), ...(variant === undefined ? {} : { variant }) });
      };

      // The bundle runs with the synchronous schema, so only `$async` is what the refusal can be about.
      const control = createScriptedProvider([{ content: '{}' }]);
      await call(object, control);
      assert.equal(control.requests.length, 1, label);

      const provider = createScriptedProvider([{ content: '{}' }]);
      const error = await rejection(() => call({ ...object, $async: true }, provider), label);
      assert.equal(error.code, 'CONFIGURATION_INVALID', label);
      assert.equal(error.message, `Request 'report': the ${asset} asset must contain a valid JSON Schema object.`, label);
      assert.equal(provider.requests.length, 0, label);
    });
  }
});

// SDLC-TEST-CASE: WI-0091-10000000_TC-ASYNC-AGENT-SCHEMA
test('WI-0091-10000000_TC-ASYNC-AGENT-SCHEMA an agent definition refuses an asynchronous output schema', async () => {
  const outputSchema = { $async: true, type: 'object' };
  await withPlaces(async (base) => {
    await writeFiles(join(base, 'agents', 'reviewer'), {
      'agent.md': ['---', 'description: Reviews the notes.', 'tools: [read]', 'allowCommands: []', 'maxRounds: 2', '---', 'You review notes.', ''].join('\n'),
      'agent.outputSchema.json': outputSchema,
    });
    await mkdir(join(base, 'workspace'));
    const definitions = [
      ['the named definition', 'reviewer'],
      ['the inline definition', { systemPrompt: 'You review notes.', tools: ['read'] as const, allowCommands: [], maxRounds: 2, outputSchema }],
    ] as const;
    for (const [label, agent] of definitions) {
      const provider = createScriptedProvider([{ content: '"no"' }]);
      const error = await rejection(() => runAgent({ agent, prompt: 'Review.', workspace: join(base, 'workspace'), settings: SETTINGS, provider, runStore: createMemoryRunStore() }), label);
      assert.equal(error.code, 'CONFIGURATION_INVALID', label);
      assert.match(error.message, /output ?schema.* is not a usable JSON Schema\./iu, label);
      assert.equal(provider.requests.length, 0, label);
    }
  }, (base) => ({ agentDirectories: [join(base, 'agents')] }));
});

// SDLC-TEST-CASE: WI-0091-10000000_TC-ASYNC-EVAL-GRADER
test('WI-0091-10000000_TC-ASYNC-EVAL-GRADER llm eval refuses a schema grader with an asynchronous schema', async () => {
  await withPlaces(async (base) => {
    const bundle = join(base, 'requests', 'report');
    await writeFiles(bundle, { 'report.prompt.md': 'Report.' });
    await writeFiles(join(bundle, 'report.eval'), {
      'a.json': { schema: EVAL_CASE_ID, parameters: {}, grader: { type: 'schema', schema: { $async: true, type: 'object' } } },
    });
    const responses = join(base, 'responses.json');
    const log = join(base, 'invocations.jsonl');
    await writeFile(responses, JSON.stringify([{ stdout: { subtype: 'success', is_error: false, result: '{}' } }]));

    let stdout = '';
    let stderr = '';
    const originalStdout = process.stdout.write.bind(process.stdout);
    const originalStderr = process.stderr.write.bind(process.stderr);
    const originalLog = console.log;
    const exitCode = await withEnvironment({ LLM_CLAUDE_EXECUTABLE: FAKE, FAKE_CLAUDE_RESPONSES: responses, FAKE_CLAUDE_LOG: log }, async () => {
      process.stdout.write = ((chunk: string | Uint8Array) => { stdout += String(chunk); return true; }) as typeof process.stdout.write;
      process.stderr.write = ((chunk: string | Uint8Array) => { stderr += String(chunk); return true; }) as typeof process.stderr.write;
      console.log = (...values: unknown[]) => { stdout += `${values.join(' ')}\n`; };
      try {
        return await main(['eval', 'report']);
      } finally {
        process.stdout.write = originalStdout;
        process.stderr.write = originalStderr;
        console.log = originalLog;
      }
    });

    assert.equal(exitCode, 1, stderr);
    assert.equal(stdout, '');
    const error = JSON.parse(stderr) as { errors: { code: string; phase: string; message: string }[] };
    assert.deepEqual(error.errors.map(({ code, phase }) => ({ code, phase })), [{ code: 'CONFIGURATION_INVALID', phase: 'configuration' }]);
    assert.equal(error.errors[0]!.message, 'Evaluation case report.eval/a.json has a schema grader whose schema cannot be compiled.');
    await assert.rejects(readFile(log), { code: 'ENOENT' }, 'the fake claude CLI was not invoked');
    const store = RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: join(base, 'runs') });
    let records = 0;
    for await (const entry of store.iterate()) records += 'record' in entry ? 1 : 0;
    assert.equal(records, 0);
  }, (base) => ({ requestsDirectory: join(base, 'requests') }));
});

// ---------------------------------------------------------------------------------------------
// WI-0091_REQ_002: synchronous schemas are unchanged
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0091-10000000_TC-SYNC-SCHEMAS-UNCHANGED
test('WI-0091-10000000_TC-SYNC-SCHEMAS-UNCHANGED schemas without $async, and with $async false, validate as before', async () => {
  await withPlaces(async () => {
    const schema = { type: 'object', required: ['n'], properties: { n: { type: 'integer' } } };
    for (const [label, outputSchema] of [['without $async', schema], ['with $async false', { ...schema, $async: false }]] as const) {
      for (const [content, status, codes] of [
        ['{"n":1}', 'success', []],
        ['{"n":"one"}', 'output_invalid', ['OUTPUT_SCHEMA_VALIDATION_FAILED']],
      ] as const) {
        const provider = createScriptedProvider([{ content }]);
        const response = await complete({ schema: REQUEST_ID, ...SETTINGS, task: 'Answer.', outputSchema, maxIterations: 1 }, { provider, runStore: createMemoryRunStore() });
        assert.equal(response.status, status, `${label}: ${JSON.stringify(response.errors)}`);
        assert.deepEqual(response.errors.map((error) => error.code), codes, label);
        assert.equal(provider.requests.length, 1, label);
      }
    }
  });
});
