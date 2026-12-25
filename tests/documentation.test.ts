import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { printHelp } from '../src/cli/help.js';
import { REQUEST_SCHEMA, RESPONSE_SCHEMA } from '../src/types.js';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));

const read = (path: string): Promise<string> => readFile(join(repositoryRoot, path), 'utf8');
const collapse = (text: string): string => text.replace(/\s+/gu, ' ');

/** The Markdown files under docs/, as repository-relative paths. */
async function referenceFiles(): Promise<string[]> {
  if (!existsSync(join(repositoryRoot, 'docs'))) return [];
  const names = await readdir(join(repositoryRoot, 'docs'), { recursive: true });
  return names.filter((name) => name.endsWith('.md')).sort().map((name) => `docs/${name}`);
}

/** The lines of a Markdown text, each with whether it belongs to a fenced code block (the fences included). */
function lines(markdown: string): { readonly text: string; readonly code: boolean }[] {
  let fence: string | undefined;
  return markdown.split('\n').map((text) => {
    const marker = /^\s*(```|~~~)/u.exec(text)?.[1];
    if (fence === undefined) {
      fence = marker;
      return { text, code: marker !== undefined };
    }
    if (marker === fence) fence = undefined;
    return { text, code: true };
  });
}

interface Section {
  readonly level: number;
  readonly title: string;
  readonly body: string;
}

/** Every heading outside code blocks, with the text up to the next heading of the same or a higher level. */
function sections(markdown: string): Section[] {
  const all = lines(markdown);
  const headings = all.flatMap((line, index) => {
    const match = line.code ? null : /^(#{1,6}) +(.+?) *$/u.exec(line.text);
    return match ? [{ index, level: match[1]!.length, title: match[2]! }] : [];
  });
  return headings.map((heading, position) => {
    const next = headings.slice(position + 1).find((other) => other.level <= heading.level);
    const body = all.slice(heading.index + 1, next?.index).map((line) => line.text).join('\n');
    return { level: heading.level, title: heading.title, body };
  });
}

/** The anchors GitHub gives the headings of a Markdown text. */
function anchors(markdown: string): Set<string> {
  const counts = new Map<string, number>();
  const found = new Set<string>();
  for (const { title } of sections(markdown)) {
    const slug = title.toLowerCase().replace(/\[([^\]]*)\]\([^)]*\)/gu, '$1').replace(/[^\p{L}\p{N} _-]/gu, '').replace(/ /gu, '-');
    const seen = counts.get(slug) ?? 0;
    counts.set(slug, seen + 1);
    found.add(seen === 0 ? slug : `${slug}-${seen}`);
  }
  return found;
}

/** The inline links of a Markdown text outside code blocks and code spans; a link text may itself hold a code span. */
function links(markdown: string): { readonly label: string; readonly target: string }[] {
  const prose = lines(markdown).filter((line) => !line.code).map((line) => line.text).join('\n');
  const found = prose.matchAll(/(`[^`\n]*`)|\[((?:`[^`]*`|[^\]`])*)\]\(([^)\s]+)\)/gu);
  return [...found].flatMap((match) => (match[3] === undefined ? [] : [{ label: collapse(match[2]!), target: match[3] }]));
}

const isExternal = (target: string): boolean => /^[a-z][a-z0-9+.-]*:/iu.test(target);

/** The relative links of the text at `path` that name no file, or no heading of the Markdown file they name. */
async function brokenLinks(path: string, markdown: string): Promise<string[]> {
  const broken: string[] = [];
  for (const { target } of links(markdown)) {
    if (isExternal(target)) continue;
    const [file = '', anchor] = target.split('#', 2);
    const resolved = file === '' ? join(repositoryRoot, path) : resolve(repositoryRoot, dirname(path), file);
    if (!existsSync(resolved)) {
      broken.push(`${path}: ${target} (no such file)`);
    } else if (anchor !== undefined && resolved.endsWith('.md')) {
      const text = file === '' ? markdown : await readFile(resolved, 'utf8');
      if (!anchors(text).has(anchor)) broken.push(`${path}: ${target} (no such heading)`);
    }
  }
  return broken;
}

/** The usage lines of `llm --help`, without their trailing comments. */
function usageLines(): string[] {
  const output: string[] = [];
  const log = console.log;
  console.log = (...values: unknown[]) => { output.push(values.join(' ')); };
  try {
    printHelp();
  } finally {
    console.log = log;
  }
  const all = output.join('\n').split('\n');
  return all.slice(0, all.indexOf('')).map((line) => collapse(line.replace(/^Usage:/u, '').replace(/ #.*$/u, '')).trim());
}

/** A command form is a usage line up to its first optional part. */
const commandForm = (usage: string): string => usage.split(' [', 1)[0]!;

/** Whether a command line starts with the command form: `<prompt>` is a quoted word, `<request.json>` a `.json` path. */
function startsWithForm(command: string, form: string): boolean {
  const pattern = form.split(' ').map((word) => {
    if (word === '<prompt>') return `(?:'[^']*'|"[^"]*")`;
    if (word === '<request.json>') return '\\S+\\.json';
    if (word.startsWith('<')) return `(?:'[^']*'|"[^"]*"|[^\\s'"-]\\S*)`;
    if (word === '-h|--help') return '(?:-h|--help)';
    return word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  }).join(' +');
  return new RegExp(`^${pattern}(?: |$)`, 'u').test(command);
}

// SDLC-TEST-CASE: WI-0066-10000000_TC-SKILL
test('WI-0066-10000000_TC-SKILL SKILL.md is short, organized by task and complete on its own', async () => {
  const skill = await read('SKILL.md');
  const front = /^---\n([\s\S]*?)\n---\n/u.exec(skill);
  assert.ok(front, 'SKILL.md starts with a front-matter block');
  assert.match(front[1]!, /^name: llm$/mu);
  assert.match(front[1]!, /^description:(?: *\S| *>-?\n +\S)/mu);

  const body = skill.slice(front[0].length).replace(/\n$/u, '');
  assert.ok(body.split('\n').length <= 360, `the text below the front matter has ${body.split('\n').length} lines`);

  const headed = sections(body).filter((section) => section.level === 2);
  const subject = (title: RegExp): string => {
    const found = headed.find((section) => title.test(section.title));
    assert.ok(found, `SKILL.md has a section ${String(title)}`);
    assert.ok(found.body.trim().length > 0, `the section ${found.title} has text`);
    return found.body;
  };
  subject(/^When to use/iu);
  subject(/^Commands$/iu);
  const inputs = subject(/^Inputs$/iu);
  const outputs = subject(/^Outputs$/iu);
  const errors = subject(/^Errors$/iu);

  const forms = [...usageLines().map(commandForm), 'llm runs summary'];
  assert.ok(forms.length > 20, 'the usage lines of llm --help were read');
  assert.deepEqual(forms.filter((form) => !body.includes(form)), [], 'commands SKILL.md does not name');

  const schemaFile = (identifier: string): string => {
    const [name, version] = identifier.split('/').slice(-2) as [string, string];
    return `schemas/${name}/${version}/${name}.schema.json`;
  };
  assert.ok(inputs.includes('--parameters'), 'the inputs include the parameters of a request');
  assert.ok(inputs.includes(schemaFile(REQUEST_SCHEMA)), 'the inputs include the request schema');
  assert.ok(outputs.includes('--format=full') && /\braw\b/u.test(outputs), 'the outputs include both formats');
  assert.ok(outputs.includes(schemaFile(RESPONSE_SCHEMA)), 'the outputs include the response schema');
  for (const needle of ['`0`', '`1`', '`2`', '`status`', '`errors`']) assert.ok(errors.includes(needle), `the errors include ${needle}`);

  const relative = links(body).map((link) => link.target).filter((target) => !isExternal(target));
  assert.deepEqual(relative.filter((target) => !/^(?:#|(?:\.\/)?schemas\/)/u.test(target)), [], 'links that leave the installed skill');
  assert.deepEqual(await brokenLinks('SKILL.md', skill), []);
});

// SDLC-TEST-CASE: WI-0066-10000000_TC-README
test('WI-0066-10000000_TC-README README.md says what llm is, how to install it and how to start', async () => {
  const readme = await read('README.md');
  const count = readme.replace(/\n$/u, '').split('\n').length;
  assert.ok(count <= 510, `README.md has ${count} lines`);

  const top = sections(readme).filter((section) => section.level === 2);
  const opening = readme.slice(0, readme.indexOf('\n## '));
  assert.match(opening, /^# llm\n/u);
  assert.match(opening, /\bllm\b[\s\S]{0,120}?\b(?:CLI|command)\b[\s\S]{0,40}?\blibrary\b/iu, 'the opening says what llm is');
  assert.match(top[0]!.title, /^Install/u, 'the install section follows the opening');
  assert.match(top[1]!.title, /^Quick start$/iu, 'the quick start follows the install section');
  assert.ok(top.some((section) => section.title === 'Agent skill installation'), 'the section "Agent skill installation" stays');

  const install = top[0]!.body;
  for (const needle of ['@mchandschuh/llm', 'https://npm.pkg.github.com', 'token', 'install_llm.mjs', '--prefix', '--help']) {
    assert.ok(install.includes(needle), `the install section names ${needle}`);
  }
  assert.ok(existsSync(join(repositoryRoot, 'scripts/install_llm.mjs')));
  assert.ok(links(install).some((link) => link.target.split('#')[0] === 'RELEASE.md'), 'the install section links RELEASE.md');

  const forms = usageLines().map(commandForm);
  const commands = lines(top[1]!.body).filter((line) => line.code).map((line) => line.text.trim()).filter((line) => /^llm(?: |$)/u.test(line));
  assert.ok(commands.length > 0, 'the quick start holds an llm command');
  assert.deepEqual(commands.filter((command) => !forms.some((form) => startsWithForm(command, form))), [], 'commands llm --help does not list');
  assert.ok(!forms.some((form) => startsWithForm('llm --no-such-option', form)), 'an unlisted command matches no form');
});

// SDLC-TEST-CASE: WI-0066-10000000_TC-REFERENCE
test('WI-0066-10000000_TC-REFERENCE the reference files are linked from README.md and no link is broken', async () => {
  const files = await referenceFiles();
  assert.ok(files.length > 0, 'docs/ holds a Markdown file');
  const readme = await read('README.md');
  const linked = new Set(links(readme).map((link) => link.target.split('#')[0]));
  assert.deepEqual(files.filter((file) => !linked.has(file)), [], 'reference files README.md does not link');

  const broken: string[] = [];
  for (const path of ['README.md', 'RELEASE.md', ...files]) broken.push(...await brokenLinks(path, await read(path)));
  assert.deepEqual(broken, []);

  assert.deepEqual(
    await brokenLinks('README.md', '# Title\n\n[gone](docs/no-such-file.md) and [there](#no-such-heading) and [here](#title)\n'),
    ['README.md: docs/no-such-file.md (no such file)', 'README.md: #no-such-heading (no such heading)'],
  );

  for (const subject of [/run records/iu, /budgets/iu, /variant digest/iu]) {
    const named = links(readme).filter((link) => subject.test(link.label) && link.target.startsWith('docs/'));
    assert.ok(named.length > 0, `README.md links ${String(subject)} by name`);
    for (const { target } of named) {
      const titles = sections(await read(target.split('#')[0]!)).map((section) => section.title);
      assert.ok(titles.some((title) => subject.test(title)), `${target} has a heading that names ${String(subject)}`);
    }
  }
});

/** The member signatures of the LlmProvider interface in a TypeScript source, whitespace collapsed. */
function providerMembers(source: string): string[] {
  const file = ts.createSourceFile('contract.ts', source, ts.ScriptTarget.ES2022, true);
  return file.statements.flatMap((statement) => (ts.isInterfaceDeclaration(statement) && statement.name.text === 'LlmProvider'
    ? statement.members.map((member) => collapse(member.getText(file)))
    : []));
}

/** The fenced TypeScript blocks of the documents. */
async function typeScriptBlocks(): Promise<{ readonly path: string; readonly source: string }[]> {
  const blocks: { path: string; source: string }[] = [];
  for (const path of ['README.md', 'SKILL.md', ...await referenceFiles()]) {
    for (const match of (await read(path)).matchAll(/^```(?:ts|typescript)\n([\s\S]*?)^```$/gmu)) blocks.push({ path, source: match[1]! });
  }
  return blocks;
}

// SDLC-TEST-CASE: WI-0066-10000000_TC-PROVIDER-CONTRACT
test('WI-0066-10000000_TC-PROVIDER-CONTRACT no document describes a provider contract that src/types.ts does not declare', async () => {
  for (const path of ['README.md', 'SKILL.md', ...await referenceFiles()]) {
    const text = collapse(await read(path));
    for (const old of [/llm\/response\/tool-capable/iu, /raw completion text/iu, /\boverload(?:s|ed)?\b/iu]) {
      assert.doesNotMatch(text, old, `${path} states the old contract`);
    }
  }

  const declared = providerMembers(await read('src/types.ts'));
  assert.equal(declared.length, 2, 'src/types.ts declares complete and validate');
  const shown = (await typeScriptBlocks()).filter((block) => block.path.startsWith('docs/')).map((block) => providerMembers(block.source));
  assert.ok(shown.some((members) => declared.every((member) => members.includes(member))), 'a file under docs/ shows both members as declared');
});

/** The diagnostics of a TypeScript module checked with the compiler settings of tsconfig.json against the package entry. */
function diagnostics(source: string): string[] {
  const configuration = ts.readConfigFile(join(repositoryRoot, 'tsconfig.json'), ts.sys.readFile);
  assert.equal(configuration.error, undefined);
  const parsed = ts.parseJsonConfigFileContent(configuration.config, ts.sys, repositoryRoot);
  const options: ts.CompilerOptions = {
    ...parsed.options,
    rootDir: repositoryRoot,
    noEmit: true,
    baseUrl: repositoryRoot,
    paths: { '@mchandschuh/llm': ['src/index.ts'] },
  };
  const example = join(repositoryRoot, 'documented-example.ts');
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile: readSource } = host;
  host.fileExists = (path) => path === example || fileExists.call(host, path);
  host.readFile = (path) => (path === example ? source : readSource.call(host, path));
  return ts.getPreEmitDiagnostics(ts.createProgram([example], options, host))
    .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '));
}

/** The `complete` method of the object that is declared as an LlmProvider. */
function providerCompleteBody(source: string): ts.Block {
  const file = ts.createSourceFile('example.ts', source, ts.ScriptTarget.ES2022, true);
  let body: ts.Block | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.type?.getText(file) === 'LlmProvider' && node.initializer && ts.isObjectLiteralExpression(node.initializer)) {
      for (const property of node.initializer.properties) {
        if (ts.isMethodDeclaration(property) && property.name.getText(file) === 'complete') body = property.body;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  assert.ok(body, 'the example declares the provider with the type LlmProvider and a complete method');
  return body;
}

/** The constructs that would let an example compile without matching the types. */
function escapes(source: string): string[] {
  const file = ts.createSourceFile('example.ts', source, ts.ScriptTarget.ES2022, true);
  const found = [...source.matchAll(/@ts-(?:ignore|expect-error|nocheck)/gu)].map((match) => match[0]);
  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.AnyKeyword || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node)) {
      found.push(node.getText(file));
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

// SDLC-TEST-CASE: WI-0066-10000000_TC-PROVIDER-EXAMPLE
test('WI-0066-10000000_TC-PROVIDER-EXAMPLE the documented LlmProvider examples type-check as written', async () => {
  const examples = (await typeScriptBlocks()).filter((block) => /(?::|implements|satisfies)\s*LlmProvider\b/u.test(block.source));
  assert.ok(examples.length > 0, 'the documentation holds an example of an injected LlmProvider');
  for (const { path, source } of examples) {
    assert.match(source, /import (?:type )?\{[^}]*\bLlmProvider\b[^}]*\} from '@mchandschuh\/llm';/u, `${path} imports LlmProvider from the package`);
    assert.deepEqual(escapes(source), [], `${path} escapes the type check`);
    assert.deepEqual(diagnostics(source), [], `${path} does not type-check`);

    const body = providerCompleteBody(source);
    const changed = `${source.slice(0, body.getStart())}{ return 'text'; }${source.slice(body.getEnd())}`;
    assert.notDeepEqual(diagnostics(changed), [], `${path}: a complete that returns a string must not type-check`);
  }
});
