// The attempt counts of the response `llm req --format=full` prints (WI-0087). Every case is provider-free: the fake claude
// CLI or a scripted provider (llm/testing), a temporary or in-memory run store, and temporary request bundles.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { main } from '../src/cli.js';
import { runRequestCommand } from '../src/cli/request-command.js';
import { LlmFailure } from '../src/errors.js';
import { RunStoreFactory, type RunRecord, type RunStore } from '../src/index.js';
import { createMemoryRunStore, createScriptedProvider, type ScriptedProvider, type ScriptedResponse } from '../src/testing.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));

type Json = Record<string, any>;

interface Fixture {
  readonly requests: string;
  /** The directory of the jsonl run store the command line uses. */
  readonly runs: string;
  /** The replies of the fake claude CLI, one per invocation, the last repeated. */
  readonly responses: (replies: readonly object[]) => Promise<void>;
}

/**
 * FIX-REQUEST-BUNDLE and FIX-FAKE-CLAUDE: bundles with their defaults.json in a temporary request directory selected
 * through a config.json in a temporary LLM_CONFIG and HOME, with the fake claude CLI and a temporary run store. The
 * environment is restored and the directory removed, also when the operation fails.
 */
async function withBundles(bundles: Readonly<Record<string, Json>>, operation: (fixture: Fixture) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'llm-response-counts-'));
  const requests = join(root, 'requests');
  const runs = join(root, 'runs');
  const responsesPath = join(root, 'responses.json');
  const overrides: Record<string, string> = {
    LLM_CONFIG: root,
    HOME: root,
    LLM_CLAUDE_EXECUTABLE: FAKE,
    FAKE_CLAUDE_RESPONSES: responsesPath,
    FAKE_CLAUDE_LOG: join(root, 'invocations.jsonl'),
    LLM_RUN_STORE: 'jsonl',
    LLM_RUN_STORE_ROOT: runs,
  };
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  try {
    for (const [name, defaults] of Object.entries(bundles)) {
      await mkdir(join(requests, name), { recursive: true });
      await writeFile(join(requests, name, `${name}.prompt.md`), 'Judge the thing.');
      await writeFile(join(requests, name, `${name}.outputSchema.json`), JSON.stringify(OUTPUT_SCHEMA));
      await writeFile(join(requests, name, `${name}.defaults.json`), JSON.stringify(defaults));
    }
    await writeFile(join(root, 'config.json'), JSON.stringify({ requestsDirectory: requests }));
    Object.assign(process.env, overrides);
    await operation({ requests, runs, responses: (replies) => writeFile(responsesPath, JSON.stringify(replies)) });
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

const OUTPUT_SCHEMA = { type: 'object', additionalProperties: false, required: ['verdict'], properties: { verdict: { type: 'string' } } };
const VALID = '{"verdict":"ok"}';
const INVALID = '{"verdict":1}';

/** One reply of the fake claude CLI; for a request with an output schema the claude provider reads `structured_output`. */
const reply = (result: string) => ({ stdout: { subtype: 'success', is_error: false, result, structured_output: JSON.parse(result) as unknown } });
const FAILED_REPLY = { stdout: { subtype: 'error_during_execution', is_error: true, result: 'the fake provider failed' }, exitCode: 1 };

/** FIX-SCRIPTED-PROVIDER: answers its n-th request with the n-th step, throwing an error step, and repeats the last one. */
function scripted(...steps: readonly (ScriptedResponse | Error)[]): ScriptedProvider {
  let next = 0;
  return createScriptedProvider(() => {
    const step = steps[Math.min(next, steps.length - 1)]!;
    next += 1;
    if (step instanceof Error) throw step;
    return step;
  });
}

interface Printed {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** `llm req <requestName> --format=full` with a scripted provider and the given store, and what it printed. */
async function request(requestName: string, requestsDirectory: string, provider: ScriptedProvider, runStore: RunStore): Promise<Printed> {
  let stdout = '';
  let stderr = '';
  const exitCode = await runRequestCommand({
    requestName,
    requestsDirectory,
    provider,
    runStore,
    debug: false,
    format: 'full',
    write: (text) => { stdout += text; },
    writeError: (text) => { stderr += text; },
  });
  return { exitCode, stdout, stderr };
}

/** Run `llm` with the given arguments and capture what it prints. */
async function run(args: readonly string[]): Promise<Printed> {
  let stdout = '';
  let stderr = '';
  const originalStdout = process.stdout.write.bind(process.stdout);
  const originalStderr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => { stdout += String(chunk); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => { stderr += String(chunk); return true; }) as typeof process.stderr.write;
  try {
    const exitCode = await main(args);
    return { exitCode, stdout, stderr };
  } finally {
    process.stdout.write = originalStdout;
    process.stderr.write = originalStderr;
  }
}

async function records(store: RunStore): Promise<RunRecord[]> {
  const found: RunRecord[] = [];
  for await (const entry of store.iterate()) {
    assert.ok('record' in entry, 'every entry of the store is a valid run record');
    found.push(entry.record);
  }
  return found;
}

/** The printed response of a call that succeeded, after it validated against response/v3. */
async function response(printed: Printed): Promise<Json> {
  assert.equal(printed.stderr, '');
  assert.equal(printed.exitCode, 0);
  const document = JSON.parse(printed.stdout) as Json;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile(JSON.parse(await readFile(join(repositoryRoot, 'schemas/response/v3/response.schema.json'), 'utf8')) as Json);
  assert.equal(validate(document), true, JSON.stringify(validate.errors));
  return document;
}

// SDLC-TEST-CASE: WI-0087-10000000_TC-COUNTS-MATCH-RECORD
test('WI-0087-10000000_TC-COUNTS-MATCH-RECORD llm req --format=full prints the failed attempts and iterations of a retried and corrected call', async () => {
  await withBundles({ judge: { maxProviderRetries: 3, maxCorrectionRounds: 1 } }, async ({ runs, responses }) => {
    await responses([FAILED_REPLY, FAILED_REPLY, FAILED_REPLY, reply(INVALID), reply(VALID)]);
    const printed = await response(await run(['req', 'judge', '--format=full']));
    assert.equal(printed.failedAttempts, 3);
    assert.equal(printed.iterations, 2);

    const stored = await records(RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: runs }));
    assert.equal(stored.length, 1);
    assert.equal(stored[0]!.runId, printed.runId);
    assert.equal(stored[0]!.attempts, 5);
    assert.equal(stored[0]!.failedAttempts, 3);
  });
});

// SDLC-TEST-CASE: WI-0087-10000000_TC-BOTH-REJECTION-KINDS
test('WI-0087-10000000_TC-BOTH-REJECTION-KINDS an attempt that rejected counts, whether its outcome is failed or unknown', async () => {
  await withBundles({ judge: { maxProviderRetries: 2 } }, async ({ requests }) => {
    const store = createMemoryRunStore();
    // An LlmFailure of another code than PROVIDER_REQUEST_FAILED ends the attempt `failed`, any other Error `unknown`.
    const provider = scripted(new LlmFailure('CONFIGURATION_INVALID', 'provider', 'refused'), new Error('lost'), { content: VALID });
    const printed = await response(await request('judge', requests, provider, store));
    assert.equal(printed.failedAttempts, 2);
    assert.equal(printed.iterations, 1);

    const stored = await records(store);
    assert.equal(stored.length, 1);
    assert.equal(stored[0]!.attempts, 3);
    assert.equal(stored[0]!.failedAttempts, 2);
  });
});

// SDLC-TEST-CASE: WI-0087-10000000_TC-ITERATIONS-MAXIMUM
test('WI-0087-10000000_TC-ITERATIONS-MAXIMUM a call with eleven answers prints iterations 10 and stays a response/v3 document', async () => {
  await withBundles({ judge: { maxCorrectionRounds: 10 } }, async ({ requests }) => {
    const store = createMemoryRunStore();
    const provider = scripted(...Array.from({ length: 10 }, () => ({ content: INVALID })), { content: VALID });
    const printed = await response(await request('judge', requests, provider, store));
    assert.equal(provider.requests.length, 11);
    assert.equal(printed.output.value, VALID);
    assert.equal(printed.iterations, 10);
    assert.equal(printed.failedAttempts, 0);

    const stored = await records(store);
    assert.equal(stored.length, 1);
    assert.equal(stored[0]!.attempts, 11);
    assert.equal(stored[0]!.failedAttempts, 0);
  });
});

// SDLC-TEST-CASE: WI-0087-10000000_TC-UNCHANGED-OUTPUT
test('WI-0087-10000000_TC-UNCHANGED-OUTPUT a single call and a rejected call print what they printed before', async () => {
  await withBundles({ plain: {}, spent: { maxProviderRetries: 1 } }, async ({ requests }) => {
    const single = await response(await request('plain', requests, scripted({ content: VALID }), createMemoryRunStore()));
    assert.equal(single.failedAttempts, 0);
    assert.equal(single.iterations, 1);

    const store = createMemoryRunStore();
    const provider = scripted(new Error('lost'));
    const rejected = await request('spent', requests, provider, store);
    assert.equal(rejected.exitCode, 1);
    assert.equal(rejected.stdout, '');
    const printed = JSON.parse(rejected.stderr) as Json;
    assert.deepEqual(Object.keys(printed).sort(), ['errors', 'status']);
    assert.equal(printed.status, 'configuration_error');
    // The limit was used up: the rejection above is that of a call that made every attempt it could.
    assert.equal(provider.requests.length, 2);
    assert.deepEqual((await records(store)).map((record) => record.status), ['attempts_exhausted']);
  });
});
