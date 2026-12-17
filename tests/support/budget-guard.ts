// Loaded before every test file (see the package.json test scripts), beside the claude guard and the run store guard.
//
// Every `complete`, `completeRequest`, chat turn and CLI call reads the `budgets` member of the layered config.json
// (`<working directory>/.config`, `<home>/.llm` and the directory `LLM_CONFIG` names) and refuses a run that is
// over a budget. A budget in the developer's own configuration must not refuse the suite's runs, so the test
// processes, and the processes they spawn, get a new empty home and no `LLM_CONFIG`. Tests that need budgets
// declare them in their own temporary directories.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'llm-budget-home-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
delete process.env.LLM_CONFIG;
process.on('exit', () => {
  rmSync(home, { recursive: true, force: true });
});
