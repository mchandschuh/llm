import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// The description strings of run-summary/v2 are read from the schema file of this repository; nothing is written.
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMA_PATH = join(repositoryRoot, 'schemas', 'run-summary', 'v2', 'run-summary.schema.json');
const MARKED = 'aggregatesChildRuns';
const LEFT_OUT = 'left out';

type Schema = Record<string, any>;

async function readSchema(): Promise<Schema> {
  return JSON.parse(await readFile(SCHEMA_PATH, 'utf8')) as Schema;
}

/** Asserts that a description names a record marked aggregatesChildRuns and says that such a record is left out. */
function assertNamesExcludedRecord(label: string, description: unknown): void {
  assert.equal(typeof description, 'string', `${label} has a description`);
  const text = description as string;
  assert.ok(text.includes(MARKED), `${label} names a record marked ${MARKED}: ${text}`);
  assert.ok(text.includes(LEFT_OUT), `${label} says that such a record is ${LEFT_OUT}: ${text}`);
}

// SDLC-TEST-CASE: WI-0095-10000000_TC-TOKEN-DESCRIPTIONS
test('WI-0095-10000000_TC-TOKEN-DESCRIPTIONS the token descriptions of run-summary/v2 name a record marked aggregatesChildRuns as left out', async () => {
  const schema = await readSchema();
  const group = schema.properties.groups.items;
  const tokenTotal = schema.$defs.tokenTotal;
  assertNamesExcludedRecord('groups[].tokens', group.properties.tokens.description);
  assertNamesExcludedRecord('$defs.tokenTotal.properties.sum', tokenTotal.properties.sum.description);
  assertNamesExcludedRecord('$defs.tokenTotal.properties.mean', tokenTotal.properties.mean.description);
});

// SDLC-TEST-CASE: WI-0095-10000000_TC-COST-DESCRIPTIONS
test('WI-0095-10000000_TC-COST-DESCRIPTIONS the cost descriptions of run-summary/v2 name a record marked aggregatesChildRuns as left out', async () => {
  const schema = await readSchema();
  const cost = schema.properties.groups.items.properties.cost;
  assertNamesExcludedRecord('groups[].cost.sums', cost.properties.sums.description);
  assertNamesExcludedRecord('groups[].cost.unknownRuns', cost.properties.unknownRuns.description);
});
