import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as root from '../src/index.js';

/**
 * Every name the root entry src/index.ts has at run time. Adding or removing a root value export changes this
 * list, and so does turning `export` into `export type` or back. tests/library-api.test.ts pins the names of
 * all exports, type-only ones included, which does not change when an export loses or gains its value.
 */
const PINNED_ROOT_VALUES: readonly string[] = [
  'AGENT_EVENT_SCHEMA',
  'CALL_EVENT_SCHEMA',
  'CLAUDE_EXECUTABLE_ENV',
  'ChatSessionConflictError',
  'ChatSessionStoreFactory',
  'ClaudeProvider',
  'DEFAULT_CHAT_SESSION_ROOT',
  'DEFAULT_CHAT_SESSION_STORE_TYPE',
  'DEFAULT_MODELS',
  'DEFAULT_PROVIDER',
  'LlmFailure',
  'OpenRouterProvider',
  'PARALLEL_TOOL_CALL_BATCH_SCHEMA',
  'PROVIDER_RECOVERY',
  'ParameterValidationFailure',
  'REGISTERED_PROVIDERS',
  'REQUEST_SCHEMA',
  'RESPONSE_SCHEMA',
  'RUN_RECORD_SCHEMA',
  'RUN_RECORD_V3_SCHEMA',
  'RUN_RECORD_V5_SCHEMA',
  'RUN_SUMMARY_SCHEMA',
  'RunRecordConflictError',
  'RunStoreFactory',
  'SIGNAL_SCHEMA',
  'TOOL_CALLS_SCHEMA',
  'TOOL_CALL_SCHEMA',
  'TOOL_DEFINITION_SCHEMA',
  'TOOL_RESULT_SCHEMA',
  'VARIANT_SCHEMA',
  'chatFactory',
  'complete',
  'completeRequest',
  'createProvider',
  'createWorkspaceTools',
  'parseRunTime',
  'percentile',
  'rate',
  'recordSignal',
  'resolveChatSessionStore',
  'resolveChatSessionStoreConfig',
  'resolveRequestVariantDigests',
  'resolveRunStore',
  'resolveRunStoreConfig',
  'runAgent',
  'selectRuns',
  'stderrDebugSink',
  'summarizeRuns',
  'variantDigest',
];

/** Compares the names an imported entry module has at run time with the pinned ones. */
function compareRuntimeNames(entry: object): { added: string[]; missing: string[] } {
  const actual = Object.keys(entry);
  return {
    added: actual.filter((name) => !PINNED_ROOT_VALUES.includes(name)).sort(),
    missing: PINNED_ROOT_VALUES.filter((name) => !actual.includes(name)).sort(),
  };
}

// SDLC-TEST-CASE: WI-0062-10000000_TC-RUNTIME-VALUES-PINNED
test('WI-0062-10000000_TC-RUNTIME-VALUES-PINNED the root entry has exactly the pinned names at run time', () => {
  const difference = compareRuntimeNames(root);
  assert.deepEqual(
    difference,
    { added: [], missing: [] },
    `run-time root exports differ from the pinned list: added [${difference.added.join(', ')}], missing [${difference.missing.join(', ')}]`,
  );
  assert.deepEqual(Object.keys(root).sort(), [...PINNED_ROOT_VALUES].sort());
  assert.ok(PINNED_ROOT_VALUES.includes('LlmFailure'), 'LlmFailure is pinned as a value');
  assert.ok(!PINNED_ROOT_VALUES.includes('LlmRequest'), 'LlmRequest is type-only');
});

// SDLC-TEST-CASE: WI-0062-10000000_TC-VALUE-DRIFT-REPORTED
test('WI-0062-10000000_TC-VALUE-DRIFT-REPORTED a lost and a gained run-time value are reported by name', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'llm-root-values-'));
  try {
    const specifier = JSON.stringify(fileURLToPath(new URL('../src/index.js', import.meta.url)));
    const load = async (name: string, source: string): Promise<object> => {
      const path = join(directory, name);
      await writeFile(path, source);
      return (await import(pathToFileURL(path).href)) as object;
    };

    const kept = Object.keys(root).filter((name) => name !== 'LlmFailure');
    const lost = await load('lost.mts', `export { ${kept.join(', ')} } from ${specifier};\nexport type { LlmFailure } from ${specifier};\n`);
    assert.deepEqual(compareRuntimeNames(lost), { added: [], missing: ['LlmFailure'] });

    const gained = await load('gained.mts', `export * from ${specifier};\nexport const LlmRequest = 1;\n`);
    assert.deepEqual(compareRuntimeNames(gained), { added: ['LlmRequest'], missing: [] });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
