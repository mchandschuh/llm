import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));

/** The types the stable exports refer to. */
const STABLE_TYPES: readonly string[] = [
  'CompleteRequestResult',
  'InlineJsonSchema',
  'JsonObject',
  'ProviderCompletionRequestBase',
  'ProviderReport',
  'ReportedAmount',
  'ResponseStatus',
  'RunCost',
  'RunFields',
  'SchemaMetadata',
  'TaskValue',
  'TokenUsage',
];
/** The types that only experimental exports refer to. */
const EXPERIMENTAL_TYPES: readonly string[] = [
  'AgentSessionSettings',
  'AgentSessionToPersist',
  'AgentSessionToolName',
  'AttemptResult',
  'CallEventBase',
  'CallOutcome',
  'PersistedAgentSession',
  'PersistedSession',
  'RunMetricOperator',
  'RunRecordContent',
  'RunSummaryTokenTotal',
  'StoreContent',
  'ToolCallDetail',
  'VariantSelectionKind',
];

/** A directory holding the type declarations of src/, emitted as `npm run build` emits them. */
let declarations = '';
let rootDeclaration = '';

function compilerOptions(): { options: ts.CompilerOptions; fileNames: string[] } {
  const config = ts.readConfigFile(join(repositoryRoot, 'tsconfig.json'), ts.sys.readFile);
  return ts.parseJsonConfigFileContent(config.config, ts.sys, repositoryRoot);
}

before(async () => {
  declarations = await mkdtemp(join(tmpdir(), 'llm-root-types-'));
  const { options, fileNames } = compilerOptions();
  const program = ts.createProgram(fileNames, { ...options, emitDeclarationOnly: true, declarationMap: false, outDir: declarations });
  const emitted = program.emit();
  assert.equal(emitted.emitSkipped, false, 'the type declarations are emitted');
  assert.deepEqual(emitted.diagnostics, []);
  await writeFile(join(declarations, 'package.json'), '{"type":"module"}\n');
  rootDeclaration = join(declarations, 'index.d.ts');
});

after(async () => {
  await rm(declarations, { recursive: true, force: true });
});

interface TypeSurface {
  /** Every name the entry exports. */
  readonly exported: readonly string[];
  /** Every type alias and interface of llm that the declarations of the exports refer to, directly or indirectly. */
  readonly referred: readonly string[];
  /** The referred types that the entry does not export. */
  readonly missing: readonly string[];
}

/** Walks the emitted declarations of everything an entry module exports. A constant behind `typeof` is not followed. */
function typeSurface(entryPath: string): TypeSurface {
  const { options } = compilerOptions();
  const program = ts.createProgram([entryPath], { ...options, rootDir: undefined, outDir: undefined, noEmit: true, skipLibCheck: false });
  const source = program.getSourceFile(entryPath);
  assert.ok(source, `cannot read ${entryPath}`);
  const diagnostics = program.getSemanticDiagnostics(source).map((entry) => ts.flattenDiagnosticMessageText(entry.messageText, '\n'));
  assert.deepEqual(diagnostics, [], `${entryPath} does not compile`);
  const checker = program.getTypeChecker();
  const module = checker.getSymbolAtLocation(source);
  assert.ok(module, `${entryPath} is not a module`);

  const own = (declaration: ts.Declaration): boolean => declaration.getSourceFile().fileName.startsWith(`${declarations.split(sep).join('/')}/`);
  const resolve = (symbol: ts.Symbol): ts.Symbol => (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol);
  const exports = checker.getExportsOfModule(module);
  const exported = new Set(exports.map(resolve));
  const queue = [...exported];
  const seen = new Set(queue);
  const referred = new Set<ts.Symbol>();
  const follow = (name: ts.Node | undefined): void => {
    if (name === undefined) return;
    const found = checker.getSymbolAtLocation(name);
    assert.ok(found, `cannot resolve ${name.getText()} in ${name.getSourceFile().fileName}`);
    const symbol = resolve(found);
    if (!symbol.declarations?.some(own)) return;
    if (symbol.flags & (ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Interface)) referred.add(symbol);
    if (!seen.has(symbol)) {
      seen.add(symbol);
      queue.push(symbol);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isTypeReferenceNode(node)) follow(node.typeName);
    else if (ts.isExpressionWithTypeArguments(node)) follow(node.expression);
    else if (ts.isImportTypeNode(node) && !node.isTypeOf) follow(node.qualifier);
    ts.forEachChild(node, visit);
  };
  // The queue grows while it is walked.
  for (const symbol of queue) {
    for (const declaration of symbol.declarations ?? []) if (own(declaration)) visit(declaration);
  }

  const names = (symbols: Iterable<ts.Symbol>): string[] => [...symbols].map((symbol) => symbol.name).sort();
  return {
    exported: names(exports),
    referred: names(referred),
    missing: names([...referred].filter((symbol) => !exported.has(symbol))),
  };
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

async function libraryApi(): Promise<string> {
  return section(await readFile(join(repositoryRoot, 'README.md'), 'utf8'), '##', 'Library API');
}

/** Checks that each name is a root export, listed under the one tier and not under the other. */
async function assertTier(names: readonly string[], tier: 'Stable' | 'Experimental'): Promise<void> {
  const { exported } = typeSurface(rootDeclaration);
  const api = await libraryApi();
  const stable = listedNames(section(api, '###', 'Stable exports'));
  const experimental = listedNames(section(api, '###', 'Experimental exports'));
  const [listed, other] = tier === 'Stable' ? [stable, experimental] : [experimental, stable];
  assert.deepEqual(names.filter((name) => !exported.includes(name)), [], 'not exported by the root');
  assert.deepEqual(names.filter((name) => !listed.includes(name)), [], `not listed under "${tier} exports"`);
  assert.deepEqual(names.filter((name) => other.includes(name)), [], 'listed in the other tier');
}

// SDLC-TEST-CASE: WI-0061-10000000_TC-ROOT-TYPES-CLOSED
test('WI-0061-10000000_TC-ROOT-TYPES-CLOSED exports every type that a root export refers to', () => {
  const surface = typeSurface(rootDeclaration);
  assert.deepEqual(surface.missing, []);
  // Each is reached in another way: a heritage clause, a member of a type alias, a return type and an import() type.
  for (const name of ['ProviderCompletionRequestBase', 'CallOutcome', 'CompleteRequestResult', 'CallObserver']) {
    assert.ok(surface.referred.includes(name), `${name} is collected`);
  }
});

// SDLC-TEST-CASE: WI-0061-10000000_TC-CLOSURE-DETECTS-GAP
test('WI-0061-10000000_TC-CLOSURE-DETECTS-GAP reports a referred type that an entry does not export', async () => {
  const { exported } = typeSurface(rootDeclaration);
  for (const omitted of ['ProviderCompletionRequestBase', 'CallOutcome']) {
    const entry = join(declarations, `without-${omitted}.mts`);
    await writeFile(entry, `export { ${exported.filter((name) => name !== omitted).join(', ')} } from './index.js';\n`);
    assert.deepEqual(typeSurface(entry).missing, [omitted]);
  }
});

// SDLC-TEST-CASE: WI-0061-10000000_TC-STABLE-TIER
test('WI-0061-10000000_TC-STABLE-TIER exports the twelve referred types as stable', async () => {
  await assertTier(STABLE_TYPES, 'Stable');
});

// SDLC-TEST-CASE: WI-0061-10000000_TC-EXPERIMENTAL-TIER
test('WI-0061-10000000_TC-EXPERIMENTAL-TIER exports the other referred types as experimental', async () => {
  await assertTier([...EXPERIMENTAL_TYPES, 'CallObserver', 'RunStore'], 'Experimental');
});

// SDLC-TEST-CASE: WI-0061-10000000_TC-EXPERIMENTAL-SHAPE-STATED
test('WI-0061-10000000_TC-EXPERIMENTAL-SHAPE-STATED says that the stable promise does not cover experimental shapes', async () => {
  const prose = (await libraryApi()).replace(/\s+/gu, ' ');
  assert.ok(prose.includes('The stable promise does not cover the shape of an experimental type that a stable export refers to.'));
});
