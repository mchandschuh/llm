import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import * as root from '../src/index.js';
import * as normalizeModule from '../src/normalize.js';
import * as projectionModule from '../src/openrouter-projection.js';
import * as promptModule from '../src/prompt.js';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));
const rootEntry = join(repositoryRoot, 'src/index.ts');

/**
 * Every name the root entry exports, values and types. Changing this list
 * changes the library API: update the tiers in README.md "Library API" too.
 */
const PINNED_ROOT_EXPORTS: readonly string[] = [
  'AGENT_EVENT_SCHEMA',
  'AgentDefinitionTool',
  'AgentEvent',
  'AgentEventBase',
  'AgentObserver',
  'AgentProviderSettings',
  'AgentRun',
  'AgentStopReason',
  'InlineAgentDefinition',
  'RunAgentOptions',
  'RunAgentResult',
  'runAgent',
  'AgentSessionSettings',
  'AgentSessionToolName',
  'AgentSessionToPersist',
  'AnyCompletionOptions',
  'AnyLlmRequest',
  'AnyLlmResponse',
  'AttemptResult',
  'CALL_EVENT_SCHEMA',
  'CallEventBase',
  'CallOutcome',
  'CLAUDE_EXECUTABLE_ENV',
  'CallEvent',
  'CallObserver',
  'ChatFactoryCreateSessionOptions',
  'ChatSessionConflictError',
  'ChatSessionStore',
  'ChatSessionStoreConfig',
  'ChatSessionStoreConfigResolutionOptions',
  'ChatSessionStoreFactory',
  'ChatSessionStoreFactoryFunction',
  'ChatSessionTimeRange',
  'ChatSessionToPersist',
  'ClaudeProvider',
  'ClaudeProviderOptions',
  'CompleteRequestOptions',
  'CompleteRequestResult',
  'CompletionOptions',
  'Credentials',
  'DataPolicy',
  'DEFAULT_CHAT_SESSION_ROOT',
  'DEFAULT_CHAT_SESSION_STORE_TYPE',
  'DEFAULT_MODELS',
  'DEFAULT_PROVIDER',
  'DebugEvent',
  'DebugSink',
  'ErrorCode',
  'ErrorPhase',
  'FileEncoding',
  'ILlmProvider',
  'InlineJsonSchema',
  'InvalidRunRecordLine',
  'JsonObject',
  'LlmAssistantMessage',
  'LlmChatMessage',
  'LlmChatProvider',
  'LlmChatSession',
  'LlmChatTurn',
  'LlmError',
  'LlmFailure',
  'LlmOutput',
  'LlmProvider',
  'LlmRequest',
  'LlmResponse',
  'LlmSystemMessage',
  'LlmToolMessage',
  'LlmUserMessage',
  'NormalizedToolOptions',
  'OpenRouterProvider',
  'PARALLEL_TOOL_CALL_BATCH_SCHEMA',
  'ParallelToolCallBatch',
  'ParameterValidationContext',
  'ParameterValidationFailure',
  'ParameterValidationFileSystem',
  'ParameterValidationIssue',
  'ParameterValidationResult',
  'ParameterValidationResultError',
  'PersistedAgentSession',
  'PersistedSession',
  'PROVIDER_RECOVERY',
  'PersistedChatSession',
  'ProviderCompletionDecision',
  'ProviderCompletionRequest',
  'ProviderCompletionRequestBase',
  'ProviderCompletionResponse',
  'ProviderRecovery',
  'ProviderReport',
  'ProviderValidationError',
  'ProviderValidationResult',
  'RawOutput',
  'REGISTERED_PROVIDERS',
  'ReportedAmount',
  'REQUEST_SCHEMA',
  'RESPONSE_SCHEMA',
  'ResponseStatus',
  'RunRecordConflictError',
  'RUN_RECORD_SCHEMA',
  'RUN_RECORD_V3_SCHEMA',
  'RUN_RECORD_V5_SCHEMA',
  'RecordSignalInput',
  'RecordSignalOptions',
  'RUN_SUMMARY_SCHEMA',
  'ReferenceFile',
  'RequestSettingsOverrides',
  'RequestVariant',
  'RequestVariantDigests',
  'RunCost',
  'RunFields',
  'RunFilter',
  'RunMetricFilter',
  'RunMetricOperator',
  'RunRecord',
  'RunRecordContent',
  'RunRecordV3',
  'RunSelection',
  'RunStore',
  'RunStoreConfig',
  'RunStoreConfigResolutionOptions',
  'RunStoreEntry',
  'RunStoreFactory',
  'RunStoreFactoryFunction',
  'RunStorePruneOptions',
  'RunStorePruneResult',
  'RunStoreTimeRange',
  'RunSummaryTokenTotal',
  'SchemaMetadata',
  'SIGNAL_SCHEMA',
  'Signal',
  'SignalSource',
  'RunSummary',
  'RunSummaryGrouping',
  'RunSummaryGroup',
  'RunSummaryMetric',
  'StoreContent',
  'StructuredOutput',
  'TaskValue',
  'TokenUsage',
  'TOOL_CALLS_SCHEMA',
  'TOOL_CALL_SCHEMA',
  'TOOL_DEFINITION_SCHEMA',
  'TOOL_RESULT_SCHEMA',
  'Thinking',
  'ToolAwareOutput',
  'ToolCall',
  'ToolCallDetail',
  'ToolCalls',
  'ToolDefinition',
  'ToolInvocationContext',
  'ToolInvoker',
  'ToolOptions',
  'ToolResult',
  'VARIANT_SCHEMA',
  'VariantInputs',
  'VariantSelectionKind',
  'WorkspaceTools',
  'WorkspaceToolsOptions',
  'chatFactory',
  'complete',
  'completeRequest',
  'createProvider',
  'createWorkspaceTools',
  'parseRunTime',
  'recordSignal',
  'percentile',
  'rate',
  'resolveRequestVariantDigests',
  'resolveChatSessionStore',
  'resolveChatSessionStoreConfig',
  'resolveRunStore',
  'resolveRunStoreConfig',
  'selectRuns',
  'stderrDebugSink',
  'summarizeRuns',
  'variantDigest',
];

const INTERNAL_VALUES: readonly (readonly [string, Readonly<Record<string, unknown>>])[] = [
  ['normalizeRequest', normalizeModule],
  ['composePrompt', promptModule],
  ['composeRequestPrompt', promptModule],
  ['composeCorrectionPrompt', promptModule],
  ['OpenRouterHttpProjection', projectionModule],
];
const INTERNAL_TYPES: readonly (readonly [string, string])[] = [
  ['NormalizedRequest', 'src/types.ts'],
  ['OpenRouterChatRequest', 'src/openrouter-projection.ts'],
  ['OpenRouterFunctionTool', 'src/openrouter-projection.ts'],
  ['OpenRouterMessage', 'src/openrouter-projection.ts'],
];
const INTERNAL_NAMES: readonly string[] = [...INTERNAL_VALUES.map(([name]) => name), ...INTERNAL_TYPES.map(([name]) => name)];

/** Lists what a module exports, type-only names included, as the TypeScript compiler sees it. */
function listExports(entryPath: string): string[] {
  const config = ts.readConfigFile(join(repositoryRoot, 'tsconfig.json'), ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, repositoryRoot);
  const program = ts.createProgram([entryPath], { ...options, noEmit: true });
  const source = program.getSourceFile(entryPath);
  assert.ok(source, `cannot read ${entryPath}`);
  const diagnostics = program.getSemanticDiagnostics(source).map((entry) => ts.flattenDiagnosticMessageText(entry.messageText, '\n'));
  assert.deepEqual(diagnostics, [], `${entryPath} does not compile`);
  const checker = program.getTypeChecker();
  const module = checker.getSymbolAtLocation(source);
  assert.ok(module, `${entryPath} is not a module`);
  return checker.getExportsOfModule(module).map((symbol) => symbol.name).sort();
}

function compareExports(actual: readonly string[], pinned: readonly string[]): { added: string[]; removed: string[] } {
  return {
    added: actual.filter((name) => !pinned.includes(name)).sort(),
    removed: pinned.filter((name) => !actual.includes(name)).sort(),
  };
}

const ROOT_SPECIFIER = /^(?:@mchandschuh\/llm|(?:\.\.?\/)+(?:src|dist)\/index(?:\.js|\.ts)?)$/u;

/** Returns the internal names a source text takes from the root entry. */
function internalImportsFromRoot(fileName: string, text: string): string[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const namespaces = new Set<string>();
  const isRoot = (node: ts.Node | undefined): boolean => node !== undefined && ts.isStringLiteral(node) && ROOT_SPECIFIER.test(node.text);
  const take = (name: string): void => {
    if (INTERNAL_NAMES.includes(name)) found.push(name);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && isRoot(node.moduleSpecifier)) {
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
      else for (const element of bindings?.elements ?? []) take((element.propertyName ?? element.name).text);
    } else if (ts.isExportDeclaration(node) && isRoot(node.moduleSpecifier) && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const element of node.exportClause.elements) take((element.propertyName ?? element.name).text);
    } else if (ts.isVariableDeclaration(node) && node.initializer) {
      const value = ts.isAwaitExpression(node.initializer) ? node.initializer.expression : node.initializer;
      if (ts.isCallExpression(value) && value.expression.kind === ts.SyntaxKind.ImportKeyword && isRoot(value.arguments[0])) {
        if (ts.isIdentifier(node.name)) namespaces.add(node.name.text);
        else if (ts.isObjectBindingPattern(node.name)) {
          for (const element of node.name.elements) take((element.propertyName ?? element.name).getText(source));
        }
      }
    } else if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && namespaces.has(node.expression.text)) {
      take(node.name.text);
    } else if (ts.isQualifiedName(node) && ts.isIdentifier(node.left) && namespaces.has(node.left.text)) {
      take(node.right.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function section(markdown: string, marker: string, heading: string): string {
  const start = markdown.indexOf(`\n${marker} ${heading}\n`);
  assert.notEqual(start, -1, `missing section: ${marker} ${heading}`);
  const rest = markdown.slice(start + 1);
  const next = new RegExp(`\\n#{2,${marker.length}} `, 'u').exec(rest);
  return next ? rest.slice(0, next.index) : rest;
}

/** The backticked names in the list items of a README subsection; prose around the lists is ignored. */
function listedNames(markdown: string): string[] {
  const names: string[] = [];
  let inItem = false;
  for (const line of markdown.split('\n')) {
    if (line.startsWith('- ')) inItem = true;
    else if (!/^\s+\S/u.test(line)) inItem = false;
    if (inItem) names.push(...[...line.matchAll(/`([^`]+)`/gu)].map((match) => match[1]!));
  }
  return names;
}

// SDLC-TEST-CASE: WI-0051-10000000_TC-ROOT-EXPORTS-PINNED
test('WI-0051-10000000_TC-ROOT-EXPORTS-PINNED pins every name the root entry exports', () => {
  const actual = listExports(rootEntry);
  assert.deepEqual(compareExports(actual, PINNED_ROOT_EXPORTS), { added: [], removed: [] });
  assert.deepEqual(actual, [...PINNED_ROOT_EXPORTS].sort());
  assert.deepEqual(actual.filter((name) => INTERNAL_NAMES.includes(name)), []);
  for (const typeOnly of ['LlmRequest', 'ClaudeProviderOptions']) {
    assert.ok(actual.includes(typeOnly), `${typeOnly} is listed`);
    assert.equal(typeOnly in root, false, `${typeOnly} has no runtime value`);
  }
});

// SDLC-TEST-CASE: WI-0051-10000000_TC-PIN-DETECTS-DRIFT
test('WI-0051-10000000_TC-PIN-DETECTS-DRIFT reports an added value, an added type, and a removed name', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'llm-root-exports-'));
  try {
    const specifier = JSON.stringify(join(repositoryRoot, 'src/index.js'));
    const extra = join(directory, 'extra.mts');
    await writeFile(extra, `export * from ${specifier};\nexport const extraValue = 1;\nexport type ExtraType = string;\n`);
    assert.deepEqual(compareExports(listExports(extra), PINNED_ROOT_EXPORTS), { added: ['ExtraType', 'extraValue'], removed: [] });

    const missing = join(directory, 'missing.mts');
    const kept = PINNED_ROOT_EXPORTS.filter((name) => name !== 'LlmRequest');
    await writeFile(missing, `export { ${kept.join(', ')} } from ${specifier};\n`);
    assert.deepEqual(compareExports(listExports(missing), PINNED_ROOT_EXPORTS), { added: [], removed: ['LlmRequest'] });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// SDLC-TEST-CASE: WI-0051-10000000_TC-INTERNAL-OUTSIDE-ROOT
test('WI-0051-10000000_TC-INTERNAL-OUTSIDE-ROOT keeps the internal symbols in their modules and off the root entry', async () => {
  for (const [name, module] of INTERNAL_VALUES) {
    assert.equal((root as Record<string, unknown>)[name], undefined, `${name} is not on the root entry`);
    assert.equal(typeof module[name], 'function', `${name} is exported by its source module`);
  }
  for (const [name, path] of INTERNAL_TYPES) {
    assert.ok(listExports(join(repositoryRoot, path)).includes(name), `${name} is exported by ${path}`);
  }

  assert.deepEqual(internalImportsFromRoot('named.mjs', "import { normalizeRequest } from '../dist/index.js';"), ['normalizeRequest']);
  assert.deepEqual(internalImportsFromRoot('type.ts', "import type { NormalizedRequest } from '@mchandschuh/llm';"), ['NormalizedRequest']);
  assert.deepEqual(internalImportsFromRoot('namespace.ts', "import * as llm from '../src/index.js';\nllm.composePrompt;"), ['composePrompt']);
  assert.deepEqual(internalImportsFromRoot('dynamic.mjs', "const { composeRequestPrompt } = await import('../../dist/index.js');"), ['composeRequestPrompt']);

  const offending: string[] = [];
  let scanned = 0;
  for (const directory of ['tests', 'samples']) {
    for (const file of await readdir(join(repositoryRoot, directory), { recursive: true })) {
      if (!/\.(?:ts|mts|js|mjs)$/u.test(file)) continue;
      scanned += 1;
      const text = await readFile(join(repositoryRoot, directory, file), 'utf8');
      offending.push(...internalImportsFromRoot(file, text).map((name) => `${directory}/${file}: ${name}`));
    }
  }
  assert.ok(scanned > 0);
  assert.deepEqual(offending, []);

  const manifest = JSON.parse(await readFile(join(repositoryRoot, 'package.json'), 'utf8')) as { exports: Record<string, unknown> };
  assert.deepEqual(Object.keys(manifest.exports), ['.', './testing']);
});

// SDLC-TEST-CASE: WI-0051-10000000_TC-LIBRARY-API-DOCS
test('WI-0051-10000000_TC-LIBRARY-API-DOCS documents the stability tiers consistently with the exports', async () => {
  const readme = await readFile(join(repositoryRoot, 'README.md'), 'utf8');
  const api = section(readme, '##', 'Library API');
  const prose = api.replace(/\s+/gu, ' ');
  assert.match(prose, /\*\*Stable \(semver-governed\):\*\* a stable export is removed or changed incompatibly only in a major release\./u);
  assert.match(prose, /\*\*Experimental:\*\* may change or be removed in any release\./u);
  assert.match(prose, /\*\*Internal:\*\* not exported from the package entry, with no compatibility promise\./u);

  const stable = listedNames(section(api, '###', 'Stable exports'));
  const experimental = listedNames(section(api, '###', 'Experimental exports'));
  const library = await readFile(join(repositoryRoot, 'docs/library.md'), 'utf8');
  const internal = listedNames(section(library, '##', 'Internal symbols'));
  const classified = [...stable, ...experimental];
  assert.deepEqual(classified.filter((name, index) => classified.indexOf(name) !== index), [], 'no name is listed twice');
  assert.deepEqual(compareExports(classified, PINNED_ROOT_EXPORTS), { added: [], removed: [] });
  assert.deepEqual([...internal].sort(), [...INTERNAL_NAMES].sort());

  assert.match(section(library, '##', 'Open consumption questions').replace(/\s+/gu, ' '), /whether sdlc uses the library or only the CLI is undecided/u);

  const skill = await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8');
  for (const name of INTERNAL_NAMES) assert.doesNotMatch(skill, new RegExp(`\\b${name}\\b`, 'u'));
  const publicExports = section(library, '##', 'Public exports');
  for (const name of INTERNAL_NAMES) assert.doesNotMatch(publicExports, new RegExp(`\\b${name}\\b`, 'u'), `docs/library.md "Public exports" does not name ${name}`);
  assert.match(section(skill, '##', 'Node.js library usage').replace(/\s+/gu, ' '), /`README\.md` "Library API"/u);
});
