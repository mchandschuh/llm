import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import * as root from '../src/index.js';
import { complete, REQUEST_SCHEMA, RESPONSE_SCHEMA } from '../src/index.js';
import type { RunRecord, RunStore, RunStoreEntry } from '../src/index.js';
import type { LlmProvider, LlmRequest, ProviderCompletionRequest, ToolInvoker } from '../src/types.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = process.cwd();

const V1_ID = 'https://schemas.handschuh.dev/llm/response/v1';
const V2_ID = 'https://schemas.handschuh.dev/llm/response/v2';
const V3_ID = 'https://schemas.handschuh.dev/llm/response/v3';
const IDENTIFIERS: Readonly<Record<string, string>> = { v1: V1_ID, v2: V2_ID, v3: V3_ID };
const SCENARIOS = ['structured-success', 'invalid-output', 'cancellation', 'tool-use', 'missing-usage-cost'] as const;
const VERSIONS = ['v1', 'v2', 'v3'] as const;
const V1_SCENARIOS = ['structured-success', 'invalid-output', 'missing-usage-cost'];
const V1_MEMBERS = ['schema', 'status', 'output', 'failedAttempts', 'iterations', 'errors'];
const NEW_MEMBERS = ['runId', 'provider', 'model', 'startedAt', 'durationMs', 'usage', 'cost', 'toolRounds', 'toolCalls', 'toolResults'];

type Doc = Record<string, any>;
type Scenario = (typeof SCENARIOS)[number];
type Version = (typeof VERSIONS)[number];

// Looked up at call time, so the file loads (and each test fails on its own) while the fixture exports do not exist yet.
const testingModule = (await import('../src/testing.js').catch(() => undefined)) as Record<string, any> | undefined;

function fixtureApi(): { requestFixture(scenario: string): LlmRequest & Doc; responseFixture(scenario: string, version: string): Doc } {
  assert.ok(testingModule, 'src/testing.ts must exist');
  assert.equal(typeof testingModule.requestFixture, 'function', 'src/testing.ts exports requestFixture');
  assert.equal(typeof testingModule.responseFixture, 'function', 'src/testing.ts exports responseFixture');
  return testingModule as never;
}

/** The documents that responseFixture returns: three in v1, five in v2 and in v3. */
function allResponses(): Array<{ scenario: Scenario; version: Version; document: Doc }> {
  const { responseFixture } = fixtureApi();
  const documents: Array<{ scenario: Scenario; version: Version; document: Doc }> = [];
  for (const scenario of SCENARIOS) {
    for (const version of VERSIONS) {
      if (version === 'v1' && !V1_SCENARIOS.includes(scenario)) continue;
      documents.push({ scenario, version, document: responseFixture(scenario, version) });
    }
  }
  return documents;
}

async function validatorOf(path: string): Promise<ValidateFunction> {
  const schema = JSON.parse(await readFile(join(repositoryRoot, path), 'utf8')) as Record<string, unknown>;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  return ajv.compile(schema);
}

/** FIX-RECORDING-STORE: an in-memory run store, so no test writes a run record to the home directory. */
class RecordingStore implements RunStore {
  readonly records: RunRecord[] = [];

  async append(record: RunRecord): Promise<void> {
    this.records.push(structuredClone(record));
  }

  async read(runId: string): Promise<RunRecord | undefined> {
    return this.records.find((record) => record.runId === runId);
  }

  async *iterate(): AsyncGenerator<RunStoreEntry> {
    for (const record of this.records) yield { record };
  }
}

/** The text of the README section with the heading, up to the next section of the same level. */
function readmeSection(readme: string, heading: string): string {
  const start = readme.indexOf(`\n${heading}\n`);
  assert.notEqual(start, -1, `README.md has the section ${heading}`);
  const level = /^#+/u.exec(heading)![0];
  const next = new RegExp(`\\n#{1,${level.length}} `, 'u').exec(readme.slice(start + heading.length + 2));
  return readme.slice(start + 1, next ? start + heading.length + 2 + next.index : undefined);
}

const FIXTURE_SECTION = '## Consumer fixtures and schema compatibility';

// SDLC-TEST-CASE: WI-0054-10000000_TC-EXPORTS
test('WI-0054-10000000_TC-EXPORTS exports the scripted provider and the four fixture names from the testing module and keeps them off the root', async () => {
  assert.ok(testingModule, 'src/testing.ts can be imported');
  assert.deepEqual(Object.keys(testingModule).sort(), ['FIXTURE_RESPONSE_VERSIONS', 'FIXTURE_SCENARIOS', 'chatSessionStoreConformance', 'createMemoryChatSessionStore', 'createMemoryRunStore', 'createScriptedProvider', 'requestFixture', 'responseFixture', 'runStoreConformance']);
  assert.equal(typeof testingModule.createScriptedProvider, 'function');
  assert.equal(typeof testingModule.requestFixture, 'function');
  assert.equal(typeof testingModule.responseFixture, 'function');
  assert.deepEqual([...testingModule.FIXTURE_SCENARIOS], ['structured-success', 'invalid-output', 'cancellation', 'tool-use', 'missing-usage-cost']);
  assert.deepEqual([...testingModule.FIXTURE_RESPONSE_VERSIONS], ['v1', 'v2', 'v3']);

  for (const name of ['FIXTURE_SCENARIOS', 'FIXTURE_RESPONSE_VERSIONS', 'requestFixture', 'responseFixture']) {
    assert.equal(name in root, false, `${name} is not on the root entry`);
    assert.equal((root as Record<string, unknown>)[name], undefined);
  }
  assert.equal(await readFile(join(repositoryRoot, 'src/index.ts'), 'utf8').then((text) => /FIXTURE_|requestFixture|responseFixture/u.test(text)), false, 'src/index.ts names no fixture export');

  const manifest = JSON.parse(await readFile(join(repositoryRoot, 'package.json'), 'utf8')) as { exports: Record<string, unknown> };
  assert.deepEqual(Object.keys(manifest.exports), ['.', './testing']);
});

// SDLC-TEST-CASE: WI-0054-10000000_TC-SCHEMA-VALID
test('WI-0054-10000000_TC-SCHEMA-VALID validates every fixture against its own schema and against no other version', async () => {
  const { requestFixture, responseFixture } = fixtureApi();
  const requestValidator = await validatorOf('schemas/request/v1/request.schema.json');
  const validators: Record<string, ValidateFunction> = {
    v1: await validatorOf('tests/fixtures/response-v1-15f0aad.schema.json'),
    v2: await validatorOf('schemas/response/v2/response.schema.json'),
    v3: await validatorOf('schemas/response/v3/response.schema.json'),
  };

  for (const scenario of SCENARIOS) {
    const request = requestFixture(scenario);
    assert.equal(requestValidator(request), true, `${scenario} request: ${JSON.stringify(requestValidator.errors)}`);
    assert.equal(request.schema, REQUEST_SCHEMA);
    assert.equal(typeof request.systemPrompt, 'string', `${scenario} request has a string systemPrompt`);
    assert.ok(request.systemPrompt!.length > 0);
    assert.equal(typeof request.provider, 'string', `${scenario} request has a provider`);
    assert.equal(typeof request.model, 'string', `${scenario} request has a model`);
  }

  const documents = allResponses();
  assert.equal(documents.length, 13, 'three v1, five v2 and five v3 fixtures');
  assert.equal(documents.filter(({ version }) => version === 'v1').length, 3);
  let cross = 0;
  for (const { scenario, version, document } of documents) {
    assert.equal(document.schema, IDENTIFIERS[version], `${scenario} ${version} names its own version`);
    for (const other of VERSIONS) {
      const valid = validators[other]!(document);
      if (other === version) assert.equal(valid, true, `${scenario} ${version} is valid for ${other}: ${JSON.stringify(validators[other]!.errors)}`);
      else {
        assert.equal(valid, false, `${scenario} ${version} must fail the ${other} schema`);
        cross += 1;
      }
    }
  }
  assert.equal(cross, 26);

  for (const scenario of V1_SCENARIOS) {
    const v1 = responseFixture(scenario, 'v1');
    assert.deepEqual(Object.keys(v1).sort(), [...V1_MEMBERS].sort(), `${scenario} v1 has exactly the six members`);
    assert.equal(validators.v1!({ ...v1, toolRounds: 0, toolCalls: 0, toolResults: [] }), false, `${scenario} v1 with the nine-member shape fails the 15f0aad schema`);
  }
});

// SDLC-TEST-CASE: WI-0054-10000000_TC-SCENARIO-CONTENT
test('WI-0054-10000000_TC-SCENARIO-CONTENT shows the named scenario in each fixture, with v1 lacking usage and cost', () => {
  const { responseFixture } = fixtureApi();
  const unknownCost = { amount: null, currency: null, source: 'unknown' };
  let checked = 0;
  for (const { scenario, version, document } of allResponses()) {
    checked += 1;
    switch (scenario) {
      case 'structured-success':
        assert.equal(document.status, 'success');
        assert.equal(document.output.$type, 'object');
        assert.equal(typeof document.output.value, 'object');
        assert.deepEqual(document.errors, []);
        break;
      case 'invalid-output':
        assert.ok(['output_invalid', 'attempts_exhausted'].includes(document.status), `${version} status ${document.status}`);
        assert.equal(document.output, null);
        assert.ok(document.errors.length >= 1);
        break;
      case 'cancellation':
        assert.equal(document.status, 'cancelled');
        assert.equal(document.output, null);
        assert.equal(document.errors[0].code, 'CANCELLED');
        break;
      case 'tool-use':
        assert.equal(document.status, 'success');
        assert.ok(document.toolRounds >= 1);
        assert.ok(document.toolCalls >= 1);
        assert.ok(document.toolResults.length >= 1);
        break;
      case 'missing-usage-cost':
        assert.equal(document.status, 'success');
        if (version === 'v1') {
          assert.equal('usage' in document, false);
          assert.equal('cost' in document, false);
        } else {
          assert.deepEqual(document.usage, {});
          assert.deepEqual(document.cost, unknownCost);
        }
        break;
    }
    if (version === 'v1') assert.deepEqual(Object.keys(document).sort(), [...V1_MEMBERS].sort(), `${scenario} v1 has exactly the six members`);
  }
  assert.equal(checked, 13);
  assert.equal(responseFixture('structured-success', 'v3').usage.inputTokens > 0, true, 'structured-success reports usage');
  assert.equal(responseFixture('structured-success', 'v3').cost.source, 'reported', 'structured-success reports its cost');
});

/** The scripted provider and the extra options that make `scenario` happen, as WI-0054's fixtures were derived. */
function scenarioRun(scenario: Scenario): { script: unknown; signal?: AbortSignal; invoker?: ToolInvoker } {
  const invoker: ToolInvoker = { async invoke() { return { found: true }; } };
  switch (scenario) {
    case 'structured-success':
      return { script: [{ content: '{"decision":"accepted"}', usage: { inputTokens: 120, outputTokens: 18 }, cost: { amount: 0.0021, currency: 'USD' } }] };
    case 'invalid-output':
      return { script: () => ({ content: '{"verdict":"unsure"}' }) };
    case 'cancellation': {
      const controller = new AbortController();
      controller.abort();
      return { script: [], signal: controller.signal, invoker };
    }
    case 'tool-use':
      return { script: [{ content: null, toolCalls: [[{ id: 'call-1', name: 'lookup', arguments: { key: 'a' } }]], decision: 'continue' }, { content: 'The record was found.' }], invoker };
    case 'missing-usage-cost':
      return { script: [{ content: 'Hello.' }] };
  }
}

// SDLC-TEST-CASE: WI-0054-10000000_TC-CURRENT-IS-REAL
test('WI-0054-10000000_TC-CURRENT-IS-REAL equals the real output for v3 and relates v2 and v1 to it', async () => {
  const { requestFixture, responseFixture } = fixtureApi();
  assert.ok(testingModule);
  const volatile = ['runId', 'startedAt', 'durationMs'];
  const without = (document: Doc, members: readonly string[]): Doc => Object.fromEntries(Object.entries(document).filter(([name]) => !members.includes(name)));

  for (const scenario of SCENARIOS) {
    const store = new RecordingStore();
    const run = scenarioRun(scenario);
    const provider: LlmProvider & { readonly requests: unknown } = testingModule.createScriptedProvider(run.script as never);
    const response = await complete(requestFixture(scenario) as LlmRequest, {
      provider,
      runStore: store,
      ...(run.signal === undefined ? {} : { signal: run.signal }),
      ...(run.invoker === undefined ? {} : { toolInvoker: run.invoker }),
    }) as unknown as Doc;
    assert.equal(response.schema, RESPONSE_SCHEMA);
    for (const member of volatile) assert.notEqual(response[member], undefined, `the real response has ${member}`);
    assert.equal(store.records.length, 1);

    const v3 = responseFixture(scenario, 'v3');
    assert.deepEqual(without(response, volatile), without(v3, volatile), `${scenario}: the v3 fixture is the real response`);
    if (scenario === 'invalid-output') assert.equal((provider.requests as ProviderCompletionRequest[]).length, 3);

    assert.deepEqual(responseFixture(scenario, 'v2'), { ...v3, schema: V2_ID }, `${scenario}: v2 is v3 apart from schema`);
    if (V1_SCENARIOS.includes(scenario)) {
      assert.deepEqual(responseFixture(scenario, 'v1'), { ...without(v3, NEW_MEMBERS), schema: V1_ID }, `${scenario}: v1 is v3 without the run, usage, cost and tool members`);
    }
  }

  // A fixture that differs from the real output in one value is not equal to it.
  const tampered = responseFixture('structured-success', 'v3');
  tampered.iterations = 2;
  assert.notDeepEqual(without(tampered, volatile), without(responseFixture('structured-success', 'v3'), volatile));
});

// SDLC-TEST-CASE: WI-0054-10000000_TC-UNKNOWN-INPUT
test('WI-0054-10000000_TC-UNKNOWN-INPUT rejects an unknown scenario or version with an Error that names it', () => {
  const { requestFixture, responseFixture } = fixtureApi();
  const thrown = (operation: () => unknown): Error => {
    try {
      operation();
    } catch (error) {
      assert.ok(error instanceof Error, 'an Error is thrown');
      return error;
    }
    assert.fail('the call returned instead of throwing');
  };

  assert.match(thrown(() => requestFixture('no-such-scenario')).message, /no-such-scenario/u);
  assert.match(thrown(() => responseFixture('no-such-scenario', 'v3')).message, /no-such-scenario/u);
  assert.match(thrown(() => responseFixture('structured-success', 'v9')).message, /v9/u);
  assert.match(thrown(() => responseFixture('structured-success', undefined as never)).message, /undefined/u);
  for (const scenario of ['cancellation', 'tool-use']) {
    const message = thrown(() => responseFixture(scenario, 'v1')).message;
    assert.ok(message.includes(scenario) && message.includes('v1'), `names ${scenario} and v1: ${message}`);
  }
  assert.equal(allResponses().length, 13, 'every known scenario and version still returns a document');
});

// SDLC-TEST-CASE: WI-0054-10000000_TC-COMPAT-TABLE
test('WI-0054-10000000_TC-COMPAT-TABLE checks the compatibility table against the schemas and constants of the checkout', async () => {
  const reference = await readFile(join(repositoryRoot, 'docs/testing.md'), 'utf8');
  const section = readmeSection(reference, FIXTURE_SECTION);
  const rows = section.split('\n').filter((line) => line.startsWith('|')).map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()));
  assert.ok(rows.length >= 8, 'the table has a header, a delimiter and six rows');
  assert.ok(rows[0]!.length === 7, 'the table has seven columns');

  const rowOf = (name: string): string[] => {
    const row = rows.find((cells) => cells[0]!.startsWith(name));
    assert.ok(row, `the table has the row ${name}`);
    return row;
  };
  for (const ref of ['`15f0aad`', '`0.3.0`', '`0.3.1`', '`0.4.0`', '`0.5.0`', 'unreleased source']) rowOf(ref);

  const types = await readFile(join(repositoryRoot, 'src/types.ts'), 'utf8');
  const requestVersion = /REQUEST_SCHEMA = 'https:\/\/schemas\.handschuh\.dev\/llm\/(request\/v\d+)'/u.exec(types)![1]!;
  const responseVersion = /RESPONSE_SCHEMA = 'https:\/\/schemas\.handschuh\.dev\/llm\/(response\/v\d+)'/u.exec(types)![1]!;
  assert.equal(responseVersion, 'response/v3');
  const unreleased = rowOf('unreleased source');
  assert.equal(unreleased[3], `\`${requestVersion}\``, 'the unreleased row produces the request version of REQUEST_SCHEMA');
  assert.equal(unreleased[5], `\`${responseVersion}\``, 'the unreleased row produces the response version of RESPONSE_SCHEMA');
  assert.doesNotMatch(unreleased[5]!, /response\/v2/u);

  for (const directory of ['request', 'response']) {
    for (const version of await readdir(join(repositoryRoot, 'schemas', directory))) {
      assert.ok(section.includes(`\`${directory}/${version}\``), `the section names ${directory}/${version}`);
    }
  }
  const prose = section.replace(/\s+/gu, ' ');
  assert.match(prose, /The tag or the commit, not the `package\.json` version, identifies a package version/u);
});

// SDLC-TEST-CASE: WI-0054-10000000_TC-DOCS-FIXTURES
test('WI-0054-10000000_TC-DOCS-FIXTURES documents the fixtures and links the sample in the README and SKILL.md', async () => {
  const readme = await readFile(join(repositoryRoot, 'README.md'), 'utf8');
  const reference = await readFile(join(repositoryRoot, 'docs/testing.md'), 'utf8');
  const section = readmeSection(reference, FIXTURE_SECTION);
  assert.doesNotMatch(FIXTURE_SECTION, /llm\/testing/u, 'the heading does not name llm/testing');
  const prose = section.replace(/\s+/gu, ' ');
  for (const name of ['FIXTURE_SCENARIOS', 'FIXTURE_RESPONSE_VERSIONS', 'requestFixture', 'responseFixture']) assert.match(prose, new RegExp(`\`${name}`, 'u'), `names ${name}`);
  for (const scenario of SCENARIOS) assert.match(prose, new RegExp(`\`${scenario}\``, 'u'), `names the scenario ${scenario}`);
  for (const version of ['v1', 'v2', 'v3']) assert.match(prose, new RegExp(`\`${version}\``, 'u'), `names the version ${version}`);
  assert.match(prose, /closed six-member shape of `schemas\/response\/v1\/response\.schema\.json` at commit `15f0aad`/u, 'states the v1 shape at 15f0aad');
  assert.match(prose, /can show only three of the five scenarios/u, 'states that v1 shows three scenarios');
  assert.match(prose, /Request fixtures follow the current `request\/v1` only/u);
  assert.match(prose, /`toolOptions`/u);
  assert.match(prose, /output schema[^.]* is an object/u);
  assert.match(prose, /\[`samples\/response-fixtures-adapter\.mjs`\]\(\.\.\/samples\/response-fixtures-adapter\.mjs\)/u, 'links the sample');
  assert.match(prose, /adapter test against both versions/u, 'says the sample is the adapter test against both versions');

  const scripted = reference.slice(reference.indexOf('\n## Scripted provider for tests: `@mchandschuh/llm/testing`\n'), reference.indexOf('\n## Consumer fixtures'));
  assert.doesNotMatch(scripted.replace(/\s+/gu, ' '), /exports one value/u, 'the one-value sentence is gone');

  const api = readmeSection(readme, '## Library API');
  const library = await readFile(join(repositoryRoot, 'docs/library.md'), 'utf8');
  const testing = readmeSection(library, '## Testing exports');
  assert.match(testing, /experimental/iu);
  for (const name of ['createScriptedProvider', 'FIXTURE_SCENARIOS', 'FIXTURE_RESPONSE_VERSIONS', 'requestFixture', 'responseFixture']) assert.match(testing, new RegExp(`\`${name}\``, 'u'), `Testing exports lists ${name}`);
  for (const tier of ['### Stable exports', '### Experimental exports']) {
    assert.doesNotMatch(readmeSection(api, tier), /FIXTURE_SCENARIOS|FIXTURE_RESPONSE_VERSIONS|requestFixture|responseFixture/u, `${tier} do not list the fixtures`);
  }

  for (const name of ['FIXTURE_SCENARIOS', 'FIXTURE_RESPONSE_VERSIONS', 'requestFixture', 'responseFixture']) assert.match(library, new RegExp(name, 'u'), `docs/library.md names ${name}`);
});

function runSample(path: string, environment: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [path], { cwd: repositoryRoot, env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => resolvePromise({ code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') }));
  });
}

// SDLC-TEST-CASE: WI-0054-10000000_TC-ADAPTER-SAMPLE
test('WI-0054-10000000_TC-ADAPTER-SAMPLE runs the adapter sample against both versions', async () => {
  const sourcePath = join(repositoryRoot, 'samples/response-fixtures-adapter.mjs');
  const home = await mkdtemp(join(tmpdir(), 'llm-fixtures-home-'));
  const runStore = await mkdtemp(join(tmpdir(), 'llm-fixtures-runs-'));
  try {
    // FIX-EMPTY-HOME: both directories stay empty, so the sample writes under neither.
    const execution = await runSample(sourcePath, { ...process.env, HOME: home, LLM_RUN_STORE: 'jsonl', LLM_RUN_STORE_ROOT: runStore });
    assert.equal(execution.code, 0, `exit ${execution.code}: ${execution.stderr}`);
    assert.equal(execution.stderr, '');
    const lines = execution.stdout.trim().split('\n');
    assert.equal(lines.length, 1, 'exactly one stdout line');
    const result = JSON.parse(lines[0]!) as Doc;
    assert.equal(result.sample, 'response-fixtures-adapter');
    assert.equal(result.ok, true);
    assert.equal(typeof result.feature, 'string');
    assert.equal(typeof result.assertions, 'object');

    const { strictV1Adapter, versionAwareAdapter, fixtures } = result.assertions as Doc;
    assert.deepEqual(fixtures, { v1: 3, laterVersions: 10 });
    assert.deepEqual(strictV1Adapter, { acceptedV1: 3, acceptedLaterVersions: 0, rejectsV1WithToolRounds: true });
    assert.equal(versionAwareAdapter.accepted, 13);
    assert.equal(versionAwareAdapter.of, 13);
    assert.equal(versionAwareAdapter.sameStatusPerScenario, true);
    for (const scenario of SCENARIOS) {
      const statuses = Object.values(versionAwareAdapter.statuses[scenario] as Record<string, string>);
      assert.equal(new Set(statuses).size, 1, `${scenario} has one status in every version that has it`);
      assert.equal(statuses.length, V1_SCENARIOS.includes(scenario) ? 3 : 2);
    }

    const source = await readFile(sourcePath, 'utf8');
    const specifiers = [...source.matchAll(/\bfrom '([^']+)'/gu)].map((match) => match[1]);
    assert.deepEqual(specifiers, ['../dist/testing.js'], 'imports only the built testing module');
    assert.doesNotMatch(source, /ClaudeProvider|OpenRouterProvider|createProvider/u, 'names no real provider');
    assert.deepEqual(await readdir(home), []);
    assert.deepEqual(await readdir(runStore), []);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(runStore, { recursive: true, force: true });
  }
});
