import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { main } from '../src/cli.js';
import { runRequestCommand, type RequestCommandOptions } from '../src/cli/request-command.js';
// Looked up at call time, so the file also loads against a source that has no variant yet.
import * as library from '../src/index.js';
import type { LlmProvider } from '../src/types.js';
import type { RequestVariant, VariantInputs } from '../src/variant.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VARIANT_ID = 'https://schemas.handschuh.dev/llm/variant/v1';
const MEMBERS = ['limits', 'model', 'outputSchema', 'promptTemplate', 'provider', 'systemPrompt', 'thinking', 'tools'];

interface Captured {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Bundle name to its files; a string is written as is, anything else as JSON. */
type Bundles = Readonly<Record<string, Readonly<Record<string, string | object>>>>;

/** FIX-REQUEST-DIRECTORY: request bundles in a temporary directory selected through LLM_CONFIG. */
async function withRequests<T>(bundles: Bundles, operation: () => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'llm-variant-'));
  const requests = join(root, 'requests');
  const previous = { LLM_CONFIG: process.env.LLM_CONFIG, HOME: process.env.HOME };
  try {
    for (const [name, files] of Object.entries(bundles)) {
      await mkdir(join(requests, name), { recursive: true });
      for (const [suffix, content] of Object.entries(files)) {
        await writeFile(join(requests, name, `${name}.${suffix}`), typeof content === 'string' ? content : JSON.stringify(content));
      }
    }
    await writeFile(join(root, 'config.json'), JSON.stringify({ requestsDirectory: requests }));
    // Isolate both the environment root and the ~/.llm home root from the operator configuration.
    process.env.LLM_CONFIG = root;
    process.env.HOME = root;
    return await operation();
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

/** Run `llm` with the given arguments and capture what it prints. */
async function run(args: readonly string[]): Promise<Captured> {
  let stdout = '';
  let stderr = '';
  const originalStdout = process.stdout.write.bind(process.stdout);
  const originalStderr = process.stderr.write.bind(process.stderr);
  const originalLog = console.log;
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
  }
}

interface Calls {
  complete: number;
  validate: number;
}

function recordingProvider(calls: Calls): LlmProvider {
  return {
    async validate() {
      calls.validate += 1;
      return { success: true, errors: [] };
    },
    async complete() {
      calls.complete += 1;
      return { content: 'provider answer', toolCalls: [], decision: 'stop' };
    },
  };
}

/** Run the `llm req` command with an injected provider and capture what it writes. */
async function command(options: Omit<RequestCommandOptions, 'debug' | 'write' | 'writeError'>): Promise<Captured> {
  let stdout = '';
  let stderr = '';
  const exitCode = await runRequestCommand({
    ...options,
    debug: false,
    write: (text) => { stdout += text; },
    writeError: (text) => { stderr += text; },
  });
  return { exitCode, stdout, stderr };
}

function printedVariant(output: Captured): RequestVariant {
  assert.equal(output.stderr, '');
  assert.equal(output.exitCode, 0);
  return JSON.parse(output.stdout) as RequestVariant;
}

function members(variant: RequestVariant): VariantInputs {
  const { schema: _schema, digest: _digest, ...inputs } = variant;
  return inputs;
}

/** A copy whose object members are inserted in the reverse order at every depth. */
function reversed(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reversed);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).reverse().map(([key, child]) => [key, reversed(child)]));
  }
  return value;
}

const BASE_INPUTS: VariantInputs = {
  promptTemplate: 'Résumé of $${topic}$$: ☃ 𝔘.\n',
  systemPrompt: 'Answer "briefly".\n',
  outputSchema: {
    type: 'object',
    properties: { b: { type: 'string' }, 10: { type: 'number' }, 2: { type: 'null' }, a: { type: 'boolean' } },
    required: ['b', 'a'],
  },
  provider: 'claude',
  model: 'sonnet',
  thinking: 'high',
  tools: [{ name: 'read', inputSchema: '{"type":"object"}', description: 'Read.' }],
  limits: { maxIterations: 4, maxFailedAttempts: 2, maxToolRounds: 5, maxToolCalls: 6 },
};

/** The canonical serialization of BASE_INPUTS, written by hand. */
const BASE_CANONICAL = '{"limits":{"maxFailedAttempts":2,"maxIterations":4,"maxToolCalls":6,"maxToolRounds":5},'
  + '"model":"sonnet",'
  + '"outputSchema":{"properties":{"10":{"type":"number"},"2":{"type":"null"},"a":{"type":"boolean"},"b":{"type":"string"}},"required":["b","a"],"type":"object"},'
  + '"promptTemplate":"Résumé of $${topic}$$: ☃ 𝔘.\\n",'
  + '"provider":"claude",'
  + '"systemPrompt":"Answer \\"briefly\\".\\n",'
  + '"thinking":"high",'
  + '"tools":[{"description":"Read.","inputSchema":"{\\"type\\":\\"object\\"}","name":"read"}]}';

// SDLC-TEST-CASE: WI-0032-10000000_TC-DIGEST-CANONICAL
test('WI-0032-10000000_TC-DIGEST-CANONICAL variantDigest is the SHA-256 of the documented canonical serialization', () => {
  const expected = createHash('sha256').update(Buffer.from(BASE_CANONICAL, 'utf8')).digest('hex');
  assert.match(expected, /^[0-9a-f]{64}$/u);
  assert.equal(library.variantDigest(BASE_INPUTS), expected);
  assert.equal(library.variantDigest(reversed(BASE_INPUTS) as VariantInputs), expected);
  // Only the eight members are hashed, so a printed variant digests to its own digest.
  assert.equal(library.variantDigest({ ...BASE_INPUTS, schema: VARIANT_ID, digest: expected } as VariantInputs), expected);
});

// SDLC-TEST-CASE: WI-0032-10000000_TC-DIGEST-INPUTS
test('WI-0032-10000000_TC-DIGEST-INPUTS changing any one listed input changes the digest', () => {
  const changes: Readonly<Record<string, VariantInputs>> = {
    promptTemplate: { ...BASE_INPUTS, promptTemplate: 'Résumé of $${topic}$$.\n' },
    systemPrompt: { ...BASE_INPUTS, systemPrompt: null },
    outputSchema: { ...BASE_INPUTS, outputSchema: { type: 'object' } },
    provider: { ...BASE_INPUTS, provider: 'openrouter' },
    model: { ...BASE_INPUTS, model: 'opus' },
    thinking: { ...BASE_INPUTS, thinking: 'low' },
    tools: { ...BASE_INPUTS, tools: [] },
    'limits.maxFailedAttempts': { ...BASE_INPUTS, limits: { ...BASE_INPUTS.limits, maxFailedAttempts: 1 } },
    'limits.maxIterations': { ...BASE_INPUTS, limits: { ...BASE_INPUTS.limits, maxIterations: 1 } },
    'limits.maxToolRounds': { ...BASE_INPUTS, limits: { ...BASE_INPUTS.limits, maxToolRounds: 1 } },
    'limits.maxToolCalls': { ...BASE_INPUTS, limits: { ...BASE_INPUTS.limits, maxToolCalls: 1 } },
  };
  const seen = new Map([[library.variantDigest(BASE_INPUTS), 'the unchanged input']]);
  for (const [name, inputs] of Object.entries(changes)) {
    const digest = library.variantDigest(inputs);
    assert.equal(seen.get(digest), undefined, `changing ${name} gives the digest of ${seen.get(digest)}`);
    seen.set(digest, name);
  }
  assert.equal(seen.size, 12);
});

// SDLC-TEST-CASE: WI-0032-10000000_TC-DIGEST-ABSENT
test('WI-0032-10000000_TC-DIGEST-ABSENT an omitted nullable member digests as its null or empty value', () => {
  const explicit: VariantInputs = {
    ...BASE_INPUTS,
    systemPrompt: null,
    outputSchema: null,
    tools: [],
    limits: { maxFailedAttempts: 2, maxIterations: 4, maxToolRounds: null, maxToolCalls: null },
  };
  const omitted = {
    promptTemplate: BASE_INPUTS.promptTemplate,
    provider: BASE_INPUTS.provider,
    model: BASE_INPUTS.model,
    thinking: BASE_INPUTS.thinking,
    limits: { maxFailedAttempts: 2, maxIterations: 4 },
  } as unknown as VariantInputs;
  assert.equal(library.variantDigest(omitted), library.variantDigest(explicit));
});

const PLACEHOLDER_BUNDLE = {
  'prompt.md': 'Describe $${topic}$$.\n',
  'prompt.system.md': 'You know $${topic}$$.\n',
  'outputSchema.json': { type: 'object', properties: { text: { type: 'string', description: 'About $${topic}$$.' } } },
  'parameters.schema.json': { type: 'object', additionalProperties: false, required: ['topic'], properties: { topic: { type: 'string' } } },
};

// SDLC-TEST-CASE: WI-0032-10000000_TC-PARAMETERS-EXCLUDED
test('WI-0032-10000000_TC-PARAMETERS-EXCLUDED parameter values change neither the dry-run document nor its digest', async () => {
  await withRequests({ describe: PLACEHOLDER_BUNDLE }, async () => {
    const first = await run(['req', 'describe', '--dry-run', '--p-topic', 'glaciers']);
    const second = await run(['req', 'describe', '--dry-run', '--p-topic', 'volcanoes']);
    const variant = printedVariant(first);
    printedVariant(second);
    assert.equal(second.stdout, first.stdout);
    assert.equal(variant.promptTemplate, PLACEHOLDER_BUNDLE['prompt.md']);
    assert.equal(variant.systemPrompt, PLACEHOLDER_BUNDLE['prompt.system.md']);
    assert.deepEqual(variant.outputSchema, PLACEHOLDER_BUNDLE['outputSchema.json']);
    assert.doesNotMatch(first.stdout, /glaciers|volcanoes/u);
  });
});

// SDLC-TEST-CASE: WI-0032-10000000_TC-DRY-RUN-DETERMINISTIC
test('WI-0032-10000000_TC-DRY-RUN-DETERMINISTIC the same bundle and settings give the same digest whatever the JSON formatting', async () => {
  const compact = {
    'prompt.md': 'Report.\n',
    'defaults.json': '{"model":"opus","maxIterations":2}',
    'outputSchema.json': '{"type":"object","properties":{"a":{"type":"string"},"b":{"type":"number"}}}',
  };
  const indented = {
    'prompt.md': 'Report.\n',
    'defaults.json': '{\n\t"maxIterations": 2,\n\t"model": "opus"\n}\n',
    'outputSchema.json': '{\n    "properties": {\n        "b": { "type": "number" },\n        "a": { "type": "string" }\n    },\n    "type": "object"\n}\n',
  };
  const [first, repeated] = await withRequests({ report: compact }, async () => [
    await run(['req', 'report', '--dry-run']),
    await run(['req', 'report', '--dry-run']),
  ] as const);
  const second = await withRequests({ report: indented }, () => run(['req', 'report', '--dry-run']));
  const digest = printedVariant(first).digest;
  assert.match(digest, /^[0-9a-f]{64}$/u);
  assert.equal(repeated.stdout, first.stdout);
  assert.equal(printedVariant(second).digest, digest);
});

const CONFIGURED_BUNDLE = {
  'prompt.md': 'Prepare a report for $${audience}$$.',
  'prompt.system.md': 'Be exact.',
  'outputSchema.json': { type: 'object', properties: { report: { type: 'string' } } },
  'defaults.json': { provider: 'openrouter', model: 'openai/gpt-5-nano', thinking: 'low', maxFailedAttempts: 5, maxIterations: 7, parameters: { audience: 'engineering' } },
  'parameters.schema.json': { type: 'object', additionalProperties: false, required: ['audience'], properties: { audience: { type: 'string' } } },
};

// SDLC-TEST-CASE: WI-0032-10000000_TC-DRY-RUN-NO-PROVIDER
test('WI-0032-10000000_TC-DRY-RUN-NO-PROVIDER a dry-run prints the resolved variant of a bundle with defaults.json and never touches the provider', async () => {
  await withRequests({ report: CONFIGURED_BUNDLE }, async () => {
    const calls: Calls = { complete: 0, validate: 0 };
    const output = await command({ requestName: 'report', dryRun: true, provider: recordingProvider(calls) });
    const variant = printedVariant(output);
    assert.ok(output.stdout.endsWith('}\n'));
    assert.deepEqual(Object.keys(variant).sort(), ['schema', 'digest', ...MEMBERS].sort());
    assert.deepEqual(members(variant), {
      promptTemplate: CONFIGURED_BUNDLE['prompt.md'],
      systemPrompt: CONFIGURED_BUNDLE['prompt.system.md'],
      outputSchema: CONFIGURED_BUNDLE['outputSchema.json'],
      provider: 'openrouter',
      model: 'openai/gpt-5-nano',
      thinking: 'low',
      tools: [],
      limits: { maxFailedAttempts: 5, maxIterations: 7, maxToolRounds: null, maxToolCalls: null },
    });
    assert.equal(variant.schema, VARIANT_ID);
    assert.equal(variant.digest, library.variantDigest(members(variant)));

    // Explicit settings override defaults.json, as they do in a run.
    const overridden = printedVariant(await command({ requestName: 'report', dryRun: true, settings: { model: 'other/model' }, provider: recordingProvider(calls) }));
    assert.equal(overridden.model, 'other/model');
    assert.notEqual(overridden.digest, variant.digest);
    assert.deepEqual(calls, { complete: 0, validate: 0 });
  });
});

// SDLC-TEST-CASE: WI-0032-10000000_TC-DRY-RUN-CLI
test('WI-0032-10000000_TC-DRY-RUN-CLI llm req <name> --dry-run [params] is accepted by the CLI and shows the runtime defaults', async () => {
  const bundle = {
    'prompt.md': 'Prepare a report for $${audience}$$.',
    'parameters.schema.json': CONFIGURED_BUNDLE['parameters.schema.json'],
  };
  await withRequests({ report: bundle }, async () => {
    const variant = printedVariant(await run(['req', 'report', '--dry-run', '--p-audience', 'public']));
    assert.equal(variant.provider, 'claude');
    assert.equal(variant.model, 'sonnet');
    assert.equal(variant.thinking, 'high');
    assert.equal(variant.limits.maxFailedAttempts, 3);
    assert.equal(variant.limits.maxIterations, 3);
    assert.equal(variant.systemPrompt, null);
    assert.equal(variant.outputSchema, null);
    assert.deepEqual(variant.tools, []);
    assert.equal(variant.limits.maxToolRounds, null);
    assert.equal(variant.limits.maxToolCalls, null);
  });
});

// SDLC-TEST-CASE: WI-0032-10000000_TC-DRY-RUN-JSON-TASK
test('WI-0032-10000000_TC-DRY-RUN-JSON-TASK the template of a task.json bundle is its parsed object before substitution', async () => {
  const taskSchema = { type: 'object', required: ['topic'], properties: { topic: { type: 'string' } } };
  const parametersSchema = { type: 'object', required: ['topic'], properties: { topic: { type: 'string' } } };
  const bundle = (task: string) => ({ 'task.json': task, 'taskSchema.json': taskSchema, 'parameters.schema.json': parametersSchema });
  const compact = await withRequests({ structured: bundle('{"operation":"describe","topic":"$${topic}$$"}') }, () => run(['req', 'structured', '--dry-run', '--p-topic', 'glaciers']));
  const indented = await withRequests({ structured: bundle('{\n  "topic": "$${topic}$$",\n  "operation": "describe"\n}\n') }, () => run(['req', 'structured', '--dry-run', '--p-topic', 'glaciers']));
  const variant = printedVariant(compact);
  assert.deepEqual(variant.promptTemplate, { operation: 'describe', topic: '$${topic}$$' });
  assert.equal(printedVariant(indented).digest, variant.digest);
});

// SDLC-TEST-CASE: WI-0032-10000000_TC-DRY-RUN-FILE-BINDINGS
test('WI-0032-10000000_TC-DRY-RUN-FILE-BINDINGS a dry-run does not read the files that file parameters name', async () => {
  const binding = { mode: 'path', type: 'text/plain', purpose: 'Input files' };
  const bundle = {
    'prompt.md': 'Review.',
    'parameters.schema.json': { type: 'object', required: ['path'], properties: { path: { type: 'string', 'x-llm-req-parameter': { file: binding } } } },
  };
  await withRequests({ review: bundle }, async () => {
    const calls: Calls = { complete: 0, validate: 0 };
    const assignments = [{ path: 'path', value: join(tmpdir(), 'llm-variant-no-such-directory', 'missing.md') }];
    printedVariant(await command({ requestName: 'review', assignments, dryRun: true, provider: recordingProvider(calls) }));
    const live = await command({ requestName: 'review', assignments, provider: recordingProvider(calls) });
    assert.equal(live.exitCode, 1);
    assert.equal(JSON.parse(live.stderr).status, 'configuration_error');
    assert.deepEqual(calls, { complete: 0, validate: 0 });
  });
});

// SDLC-TEST-CASE: WI-0032-10000000_TC-DRY-RUN-INVALID-PARAMETERS
test('WI-0032-10000000_TC-DRY-RUN-INVALID-PARAMETERS a dry-run with invalid parameters fails exactly as a run does', async () => {
  const bundle = {
    'prompt.md': 'Prepare a report for $${audience}$$.',
    'parameters.schema.json': {
      type: 'object',
      additionalProperties: false,
      required: ['audience'],
      properties: {
        audience: { type: 'string', 'x-llm-req-parameter': { validation: { function: "(value) => value !== 'forbidden' || 'audience is forbidden'" } } },
      },
    },
  };
  await withRequests({ report: bundle }, async () => {
    const calls: Calls = { complete: 0, validate: 0 };
    // The bundle itself resolves, so the failures below are caused by the parameters.
    printedVariant(await command({ requestName: 'report', parameters: '{"audience":"public"}', dryRun: true, provider: recordingProvider(calls) }));
    const layers = [
      { parameters: '{}', message: /do not satisfy the parameter schema/u },
      { parameters: '{"audience":"forbidden"}', message: /audience is forbidden/u },
    ];
    for (const layer of layers) {
      const dry = await command({ requestName: 'report', parameters: layer.parameters, dryRun: true, provider: recordingProvider(calls) });
      const live = await command({ requestName: 'report', parameters: layer.parameters, provider: recordingProvider(calls) });
      assert.equal(dry.exitCode, 1);
      assert.equal(dry.stdout, '');
      const report = JSON.parse(dry.stderr) as { status: string; errors: Array<{ message: string }> };
      assert.equal(report.status, 'configuration_error');
      assert.match(report.errors[0]!.message, layer.message);
      assert.equal(dry.stderr, live.stderr);
      assert.equal(live.exitCode, 1);
    }
    assert.deepEqual(calls, { complete: 0, validate: 0 });
  });
});

// SDLC-TEST-CASE: WI-0032-10000000_TC-RUN-UNCHANGED
test('WI-0032-10000000_TC-RUN-UNCHANGED without --dry-run, llm req still calls the provider once and prints its output', async () => {
  await withRequests({ report: CONFIGURED_BUNDLE }, async () => {
    const calls: Calls = { complete: 0, validate: 0 };
    const output = await command({ requestName: 'report', provider: recordingProvider(calls) });
    assert.equal(output.exitCode, 0);
    assert.equal(output.stderr, '');
    assert.equal(output.stdout, 'provider answer');
    assert.equal(calls.complete, 1);
  });
});

// SDLC-TEST-CASE: WI-0032-10000000_TC-VARIANT-SCHEMA
test('WI-0032-10000000_TC-VARIANT-SCHEMA the dry-run document validates against schemas/variant/v1 and the schema rejects malformed variants', async () => {
  const schema = JSON.parse(await readFile(join(repositoryRoot, 'schemas/variant/v1/variant.schema.json'), 'utf8')) as {
    $id: string;
    examples?: RequestVariant[];
    'x-negativeExamples'?: Array<{ name: string; data: Record<string, unknown>; reason: string }>;
  };
  assert.equal(schema.$id, VARIANT_ID);
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile(schema);

  const document = await withRequests({ report: CONFIGURED_BUNDLE }, async () => printedVariant(await run(['req', 'report', '--dry-run'])));
  assert.equal(validate(document), true, JSON.stringify(validate.errors));

  assert.ok((schema.examples ?? []).length > 0, 'the schema has an example');
  for (const example of schema.examples ?? []) {
    assert.equal(validate(example), true, JSON.stringify(validate.errors));
    assert.equal(example.digest, library.variantDigest(members(example)), 'an example states its own digest');
  }
  const negatives = schema['x-negativeExamples'] ?? [];
  for (const negative of negatives) {
    assert.equal(validate(negative.data), false, `${negative.name} should fail: ${negative.reason}`);
  }
  assert.ok(negatives.some((negative) => !('digest' in negative.data)), 'a negative example lacks digest');
  assert.ok(negatives.some((negative) => Object.keys(negative.data).some((key) => !['schema', 'digest', ...MEMBERS].includes(key))), 'a negative example has an extra member');

  const required = ['schema', 'digest', ...MEMBERS];
  for (const member of required) {
    const { [member]: _removed, ...incomplete } = document as unknown as Record<string, unknown>;
    assert.equal(validate(incomplete), false, `a document without ${member} fails`);
  }
  assert.equal(validate({ ...document, extra: true }), false);
  assert.equal(validate({ ...document, digest: document.digest.toUpperCase() }), false);
});

// SDLC-TEST-CASE: WI-0032-10000000_TC-EXPORTS
test('WI-0032-10000000_TC-EXPORTS variantDigest, VARIANT_SCHEMA and the variant types are exported from src/index.ts', async () => {
  assert.equal(library.VARIANT_SCHEMA, VARIANT_ID);
  assert.match(library.variantDigest(BASE_INPUTS), /^[0-9a-f]{64}$/u);
  const declarations = await readFile(join(repositoryRoot, 'dist/index.d.ts'), 'utf8');
  const exported = [...declarations.matchAll(/^export (?:type )?\{([^}]*)\}/gmu)].flatMap((match) => match[1]!.split(',').map((name) => name.trim()));
  for (const name of ['variantDigest', 'VARIANT_SCHEMA', 'VariantInputs', 'RequestVariant']) {
    assert.ok(exported.includes(name), `dist/index.d.ts exports ${name}`);
  }
});

// SDLC-TEST-CASE: WI-0032-10000000_TC-USAGE-LINES
test('WI-0032-10000000_TC-USAGE-LINES the llm req usage lines of llm --help and llm req -h name --dry-run', async () => {
  await withRequests({ report: { 'prompt.md': 'Report.' } }, async () => {
    for (const args of [['--help'], ['req', '-h']]) {
      const output = await run(args);
      assert.equal(output.exitCode, 0);
      const line = output.stdout.split('\n').find((entry) => entry.includes('llm req <request-name> [--parameters'));
      assert.ok(line, `${args.join(' ')} prints the usage line`);
      assert.ok(line.endsWith('[--debug] [--dry-run]'), `${args.join(' ')} prints: ${line}`);
    }
  });
});
