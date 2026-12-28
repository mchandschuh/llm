import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// WI-0090: `runAgent` appends the same run records as `llm agent`, so the statements about agent run records hold for both.
const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));

const read = (path: string): Promise<string> => readFile(join(repositoryRoot, path), 'utf8');
const collapse = (text: string): string => text.replace(/\s+/gu, ' ').trim();
const sentences = (text: string): string[] => collapse(text).split(/(?<=[.!?]) (?=[A-Z`])/u);

/** The blank-line-separated blocks of a Markdown text. */
const paragraphs = (markdown: string): string[] => markdown.split(/\n[ \t]*\n/u);

/** The list items of a Markdown text, each with its continuation lines. */
function listItems(markdown: string): string[] {
  const items: string[] = [];
  let open = false;
  for (const line of markdown.split('\n')) {
    if (line.startsWith('- ')) {
      items.push(line);
      open = true;
    } else if (open && line.startsWith('  ')) {
      items[items.length - 1] += `\n${line}`;
    } else {
      open = false;
    }
  }
  return items;
}

/** The one candidate that holds `needle`; a passage that was removed or doubled fails here. */
function only(candidates: readonly string[], needle: string): string {
  const found = candidates.map(collapse).filter((candidate) => candidate.includes(needle));
  assert.equal(found.length, 1, `one passage holds ${needle}`);
  return found[0]!;
}

/** Whether a passage speaks of the agent runs of both: it names both, or names neither and still speaks of an agent. */
function holdsForBoth(passage: string): boolean {
  const namesCommand = passage.includes('`llm agent`');
  const namesLibrary = passage.includes('`runAgent`');
  if (namesCommand || namesLibrary) return namesCommand && namesLibrary;
  const prose = passage.replace(/\[[^\]]*\]\([^)]*\)/gu, ' ').replace(/`[^`]*`/gu, ' ');
  return /\bagent\b/iu.test(prose);
}

/** Every `description` string of a JSON value, at any depth. */
function descriptions(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(descriptions);
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, member]) => (key === 'description' && typeof member === 'string' ? [member] : descriptions(member)));
}

// SDLC-TEST-CASE: WI-0090-10000000_TC-PARENT-RUN-ID
test('WI-0090-10000000_TC-PARENT-RUN-ID the sentence about parentRunId names runAgent runs', async () => {
  const sentence = only(sentences(await read('docs/run-records.md')), 'and `parentRunId` only for');

  assert.ok(sentence.includes('`runAgent`'), `names runAgent runs: ${sentence}`);
  assert.ok(sentence.includes('`llm agent`'), `names llm agent runs: ${sentence}`);
  assert.match(sentence, /evaluator runs of `llm eval`/u);
  assert.match(sentence, /no other record carries either\.$/u);
});

// SDLC-TEST-CASE: WI-0090-10000000_TC-AGENT-RUN-PLACES
test('WI-0090-10000000_TC-AGENT-RUN-PLACES every listed statement about agent run records applies to llm agent and runAgent', async () => {
  const runRecords = await read('docs/run-records.md');
  const budgets = await read('docs/budgets.md');
  const qualitySignals = await read('docs/quality-signals.md');
  const responses = await read('docs/requests-and-responses.md');

  const versions = only(paragraphs(runRecords), 'A record conforms to').split('; or, ');
  const operationRow = only(runRecords.split('\n'), '| Operation |');
  assert.ok(operationRow.includes('`aggregatesChildRuns`'), 'the Operation row describes aggregatesChildRuns');
  const passages: readonly (readonly [string, string])[] = [
    ['run-records.md, the run-record/v4 part of the record versions', only(versions, 'schemas/run-record/v4/')],
    ['run-records.md, the run-record/v5 part of the record versions', only(versions, 'schemas/run-record/v5/')],
    ['run-records.md, aggregatesChildRuns in the Operation row', operationRow.slice(operationRow.indexOf('`aggregatesChildRuns`'))],
    ['run-records.md, the --parent row', only(runRecords.split('\n'), '| `--parent <run-id>` |')],
    ['budgets.md, a record with aggregatesChildRuns', only(sentences(budgets), 'A record with `aggregatesChildRuns`')],
    ['quality-signals.md, the token values of the summary', only(listItems(qualitySignals), '`tokens.input`')],
    ['quality-signals.md, the records an agent run leaves', only(paragraphs(qualitySignals), 'one record for each of its rounds')],
    ['quality-signals.md, measuredRuns of cache-reuse', only(listItems(qualitySignals), '`measuredRuns`: ')],
    ['requests-and-responses.md, tool_rounds_exhausted', only(listItems(responses), '- `tool_rounds_exhausted`:')],
  ];
  const failures = passages.filter(([, passage]) => !holdsForBoth(passage)).map(([place]) => place);

  for (const version of ['v4', 'v5']) {
    const path = `schemas/run-record/${version}/run-record.schema.json`;
    const schema = JSON.parse(await read(path)) as { readonly description: string };
    if (!/round or run of an agent\b/u.test(collapse(schema.description))) failures.push(`${path}: the description lists no round or run of an agent`);
    for (const sentence of descriptions(schema).flatMap(sentences)) {
      if (sentence.includes('`llm agent`') && !sentence.includes('`runAgent`')) failures.push(`${path}: ${sentence}`);
    }
  }

  assert.deepEqual(failures, []);
});

// SDLC-TEST-CASE: WI-0090-10000000_TC-LIBRARY-LIST
test('WI-0090-10000000_TC-LIBRARY-LIST the export list of docs/library.md names runAgent', async () => {
  const library = await read('docs/library.md');
  const marker = 'The public exports also include:\n\n';
  assert.ok(library.includes(marker), 'the export list is there');
  const list = library.slice(library.indexOf(marker) + marker.length).split('\n\n')[0]!;
  const items = listItems(list);

  assert.ok(items.length > 0, 'the list has items');
  assert.ok(items.some((item) => /`runAgent[`(]/u.test(item)), 'an item of the list names runAgent');
});

// SDLC-TEST-CASE: WI-0090-10000000_TC-COMMAND-ONLY
test('WI-0090-10000000_TC-COMMAND-ONLY the statement that llm agent records no operationId stays', async () => {
  const paragraph = only(paragraphs(await read('docs/run-records.md')), '**Runs of one operation.**');

  assert.ok(paragraph.includes('`llm agent` records no `operationId`'), 'the command records no operationId');
  assert.doesNotMatch(paragraph, /`runAgent`[^.]*records? no `operationId`/u);
});
