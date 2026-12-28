// The description of `attempts` in the run-record schemas (WI-0096): it counts the requests handed to the provider,
// as `complete` and `completeRequest` count them since WI-0064. Reads the shipped schema files only.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VERSIONS = ['v1', 'v2', 'v3', 'v4', 'v5'] as const;

async function attemptsDescription(version: string): Promise<string> {
  const path = join(repositoryRoot, 'schemas/run-record', version, 'run-record.schema.json');
  const schema = JSON.parse(await readFile(path, 'utf8')) as { properties: { attempts: { description: string } } };
  return schema.properties.attempts.description;
}

// SDLC-TEST-CASE: WI-0096-10000000_TC-ATTEMPTS-DESCRIPTIONS
test('WI-0096-10000000_TC-ATTEMPTS-DESCRIPTIONS the attempts description of every run-record schema counts the requests handed to the provider', async () => {
  for (const version of VERSIONS) {
    const description = await attemptsDescription(version);
    const message = `run-record/${version}: ${description}`;
    assert.ok(description.includes('handed to the provider'), message);
    assert.ok(description.includes('in flight'), message);
    assert.match(description, /\bcancel/, message);
    assert.equal(description.includes('returned calls'), false, message);
  }
});
