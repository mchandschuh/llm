import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The text of one sentence of the rule D12 stated before it was revoked. */
const FORMER_RULE = 'must state that explicit human operator confirmation is required';

// SDLC-TEST-CASE: WI-0088-10000000_TC-D12-REVOKED
test('WI-0088-10000000_TC-D12-REVOKED D12 records the revocation and the places revoked with it', async () => {
  const decisions = await readFile(join(repositoryRoot, 'requests/decisions.md'), 'utf8');
  const entries = decisions.split(/^(?=## )/mu).filter((section) => section.startsWith('## D12'));
  assert.equal(entries.length, 1, 'requests/decisions.md has exactly one D12 entry');

  const entry = entries[0]!.replace(/\s+/gu, ' ');
  for (const needle of [
    'revoked', 'Michael Handschuh', '2026-12-25', '23c0933', 'D08', 'D10', 'requests/README.md',
    'Authority and operator edit gate', 'Work-item contract references and edit gate',
  ]) {
    assert.ok(entry.includes(needle), `D12 contains "${needle}"`);
  }

  // The old rule may remain only as what D12 said before: the revocation comes first.
  const body = entries[0]!.slice(entries[0]!.indexOf('\n') + 1).replace(/\s+/gu, ' ');
  const formerRule = body.indexOf(FORMER_RULE);
  if (formerRule >= 0) {
    const revoked = body.indexOf('revoked');
    assert.ok(revoked >= 0 && revoked < formerRule, 'D12 says it is revoked before it gives the former rule');
  }
});
