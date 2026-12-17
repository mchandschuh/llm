// Loaded before every test file (see the package.json test scripts), beside the claude guard.
//
// Every `complete`, `completeRequest`, chat turn and CLI call appends a run record to the configured run store,
// whose default is ~/.llm/runs. Point the store at a temporary directory that the test processes, and the
// processes they spawn, inherit, so that no test writes a run record into the user's home. Tests that inspect
// records use their own roots or injected stores.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'llm-run-store-'));
process.env.LLM_RUN_STORE = 'jsonl';
process.env.LLM_RUN_STORE_ROOT = root;
process.on('exit', () => {
  rmSync(root, { recursive: true, force: true });
});
