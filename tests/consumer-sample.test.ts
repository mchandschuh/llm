import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

interface SummaryGroup {
  readonly key: string | null;
  readonly runs: number;
  readonly metrics: Record<string, unknown>;
}

interface SampleResult {
  readonly sample?: string;
  readonly ok?: boolean;
  readonly feature?: string;
  readonly assertions?: {
    readonly requestName?: string;
    readonly runs?: readonly { readonly runId: string; readonly variantDigest: string; readonly value: number }[];
    readonly summary?: {
      readonly schema?: string;
      readonly by?: string;
      readonly groups?: readonly SummaryGroup[];
    };
  };
}

const samplePath = join(resolve(process.cwd(), 'samples'), 'consumer-measurement.mjs');

function runSample(environment: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [samplePath], { cwd: process.cwd(), env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => resolvePromise({ code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') }));
  });
}

/** Run the sample with HOME and LLM_RUN_STORE_ROOT at two empty directories, run `inspect`, and remove both directories. */
async function withEmptyDirectories<T>(inspect: (home: string, storeRoot: string, execution: { code: number | null; stdout: string; stderr: string }) => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), 'llm-consumer-home-'));
  const storeRoot = await mkdtemp(join(tmpdir(), 'llm-consumer-store-'));
  try {
    const execution = await runSample({ ...process.env, HOME: home, LLM_RUN_STORE: 'jsonl', LLM_RUN_STORE_ROOT: storeRoot });
    return await inspect(home, storeRoot, execution);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(storeRoot, { recursive: true, force: true });
  }
}

// SDLC-TEST-CASE: WI-0053-10000000_TC-SAMPLE-FLOW
test('WI-0053-10000000_TC-SAMPLE-FLOW the consumer sample reads a per-variant summary with the signal recorded for each run ID', async () => {
  await withEmptyDirectories(async (_home, _storeRoot, execution) => {
    assert.equal(execution.code, 0, `the sample exited ${execution.code}: ${execution.stderr}`);
    assert.equal(execution.stderr, '');
    const lines = execution.stdout.trim().split('\n');
    assert.equal(lines.length, 1, 'the sample must print exactly one JSON line');
    const result = JSON.parse(lines[0]!) as SampleResult;
    assert.equal(result.sample, 'consumer-measurement');
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(typeof result.feature, 'string');
    assert.ok(result.assertions !== null && typeof result.assertions === 'object');

    const { requestName, runs, summary } = result.assertions!;
    assert.equal(typeof requestName, 'string');
    await access(join(process.cwd(), 'samples', 'consumer-requests', requestName!, `${requestName}.prompt.md`));

    assert.equal(runs?.length, 2);
    assert.deepEqual(runs!.map((run) => run.value).sort(), [0, 1]);
    assert.equal(new Set(runs!.map((run) => run.runId)).size, 2);
    assert.ok(runs!.every((run) => typeof run.runId === 'string' && run.runId !== ''));
    assert.equal(new Set(runs!.map((run) => run.variantDigest)).size, 2);
    assert.ok(runs!.every((run) => /^[0-9a-f]{64}$/u.test(run.variantDigest)));

    assert.equal(summary?.schema, 'https://schemas.handschuh.dev/llm/run-summary/v2');
    assert.equal(summary?.by, 'variant');
    assert.equal(summary?.groups?.length, 2);
    assert.deepEqual(summary!.groups!.map((group) => group.key).sort(), runs!.map((run) => run.variantDigest).sort());
    for (const run of runs!) {
      const group: SummaryGroup | undefined = summary!.groups!.find((candidate) => candidate.key === run.variantDigest);
      assert.ok(group, `no summary group for the variant ${run.variantDigest}`);
      assert.equal(group.runs, 1);
      assert.deepEqual(group.metrics['consumer.accepted'], { count: 1, mean: run.value, min: run.value, max: run.value, runShare: 1 });
    }

    const source = await readFile(samplePath, 'utf8');
    for (const name of ['ClaudeProvider', 'OpenRouterProvider', 'createProvider']) {
      assert.equal(source.includes(name), false, `the sample must not name ${name}`);
    }
    const imports = [...source.matchAll(/from\s+'([^']+)'/gu)].map((match) => match[1]!).filter((specifier) => !specifier.startsWith('node:')).sort();
    assert.deepEqual(imports, ['../dist/index.js', '../dist/testing.js']);
  });
});

// SDLC-TEST-CASE: WI-0053-10000000_TC-SAMPLE-STORE-ISOLATION
test('WI-0053-10000000_TC-SAMPLE-STORE-ISOLATION the consumer sample writes nothing to the configured run store or the home directory', async () => {
  await withEmptyDirectories(async (home, storeRoot, execution) => {
    assert.equal(execution.code, 0, `the sample exited ${execution.code}: ${execution.stderr}`);
    assert.deepEqual(await readdir(home, { recursive: true }), []);
    assert.deepEqual(await readdir(storeRoot, { recursive: true }), []);
  });
});

// SDLC-TEST-CASE: WI-0053-10000000_TC-README-LINK
test('WI-0053-10000000_TC-README-LINK README.md links the sample as the reference consumer flow', async () => {
  const readme = await readFile(join(process.cwd(), 'docs/quality-signals.md'), 'utf8');
  const link = /\]\(\.\.\/samples\/consumer-measurement\.mjs\)/u.exec(readme);
  assert.ok(link, 'docs/quality-signals.md must link samples/consumer-measurement.mjs');
  const start = readme.lastIndexOf('\n\n', link.index);
  const end = readme.indexOf('\n\n', link.index);
  const passage = readme.slice(start === -1 ? 0 : start, end === -1 ? readme.length : end);
  assert.match(passage, /reference consumer flow/u);
  assert.match(passage, /completeRequest/u);
  assert.match(passage, /recordSignal/u);
  assert.match(passage, /summarizeRuns/u);
  await access(samplePath);
});
