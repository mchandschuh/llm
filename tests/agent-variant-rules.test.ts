// A declared variant that, applied to its definition, breaks a rule of agent-definition/v1 makes the agent invalid
// (WI-0092). Every case is provider-free: `runAgent` with scripted providers (llm/testing) and an in-memory run store,
// and `main` with the fake claude CLI and temporary stores, all inside temporary directories that are also HOME.
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.js';
import { LlmFailure, runAgent, type RunAgentOptions, type RunRecord, type RunStore, type RunStoreEntry } from '../src/index.js';
import { RunStoreFactory } from '../src/run-store.js';
import { createScriptedProvider, type ScriptedProvider } from '../src/testing.js';

const FAKE = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/fake-claude.mjs');
const VARIANTS_ID = 'https://schemas.handschuh.dev/llm/agent-variants/v1';
const RUN_WITHOUT_ALLOWLIST = 'the run tool requires at least one --allow-command.';

// ---------------------------------------------------------------------------------------------
// Helpers only this file uses.
// ---------------------------------------------------------------------------------------------

type Json = Record<string, any>;

/** An in-memory run store that keeps every appended record. */
class RecordingStore implements RunStore {
  readonly records: RunRecord[] = [];

  async append(record: RunRecord): Promise<void> {
    this.records.push(structuredClone(record));
  }

  async read(runId: string): Promise<RunRecord | undefined> {
    return this.records.find((record) => record.runId === runId);
  }

  async *iterate(): AsyncGenerator<RunStoreEntry> {
    for (const record of this.records) yield { record };
  }

  async appendSignal(): Promise<void> {}
}

/** FIX-AGENTS: the temporary places of one test. */
interface Places {
  readonly agents: string;
  readonly current: string;
  readonly runs: string;
  readonly workspace: string;
  /** An executable that an allowlist can name. */
  readonly executable: string;
}

async function withEnvironment<T>(values: Readonly<Record<string, string | undefined>>, operation: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  const apply = (entries: Readonly<Record<string, string | undefined>>): void => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(values);
  try {
    return await operation();
  } finally {
    apply(previous);
  }
}

/** Temporary places with HOME, the configuration and every store inside them, removed afterwards. */
async function withPlaces<T>(operation: (places: Places) => Promise<T>): Promise<T> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'llm-agent-variant-rules-')));
  const places: Places = {
    agents: join(base, 'agents'),
    current: join(base, 'current'),
    runs: join(base, 'runs'),
    workspace: join(base, 'workspace'),
    executable: join(base, 'tool.sh'),
  };
  const configuration = join(base, 'configuration');
  try {
    for (const directory of [places.agents, places.current, places.workspace, configuration]) await mkdir(directory);
    await writeFile(places.executable, '#!/bin/sh\nexit 0\n');
    await chmod(places.executable, 0o755);
    await writeFile(join(configuration, 'config.json'), JSON.stringify({ agentDirectories: [places.agents] }));
    return await withEnvironment({
      HOME: base,
      LLM_CONFIG: configuration,
      LLM_RUN_STORE: 'jsonl',
      LLM_RUN_STORE_ROOT: places.runs,
      LLM_CHAT_SESSION_STORE: 'tempFile',
      LLM_CHAT_SESSION_ROOT: join(base, 'sessions'),
      LLM_CHAT_ID: undefined,
    }, () => operation(places));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

interface Definition {
  readonly tools: readonly string[];
  readonly allow?: readonly string[];
  /** The variants of `agent.variants.json`; the first one is the default. No file when left out. */
  readonly variants?: Readonly<Record<string, Json>>;
  readonly policy?: Json;
  /** Further files of the agent directory. */
  readonly files?: Readonly<Record<string, string>>;
}

/** Writes the files of `<agents>/<name>/`, replacing what was there, and returns the path of its variants file. */
async function defineAgent(places: Places, name: string, definition: Definition): Promise<string> {
  const directory = join(places.agents, name);
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true });
  const text = [
    '---',
    `description: The agent ${name}.`,
    `tools: [${definition.tools.join(', ')}]`,
    `allowCommands: [${(definition.allow ?? []).map((entry) => JSON.stringify(entry)).join(', ')}]`,
    'maxRounds: 3',
    '---',
    '',
    `The system prompt of ${name}.`,
    '',
  ].join('\n');
  await writeFile(join(directory, 'agent.md'), text);
  const variantsPath = join(directory, 'agent.variants.json');
  if (definition.variants !== undefined) {
    await writeFile(variantsPath, JSON.stringify({
      schema: VARIANTS_ID,
      default: Object.keys(definition.variants)[0],
      variants: definition.variants,
      policy: definition.policy ?? { type: 'fixed' },
    }));
  }
  for (const [file, content] of Object.entries(definition.files ?? {})) await writeFile(join(directory, file), content);
  return variantsPath;
}

/** A provider that answers every request at once. */
const answering = (): ScriptedProvider => createScriptedProvider(() => ({ content: 'done' }));

interface Captured {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run `llm` in the current directory of the places and capture what it prints. */
async function run(args: readonly string[], places: Places): Promise<Captured> {
  let stdout = '';
  let stderr = '';
  const originalStdout = process.stdout.write.bind(process.stdout);
  const originalStderr = process.stderr.write.bind(process.stderr);
  const originalLog = console.log;
  const originalDirectory = process.cwd();
  process.chdir(places.current);
  process.stdout.write = ((chunk: string | Uint8Array) => { stdout += String(chunk); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => { stderr += String(chunk); return true; }) as typeof process.stderr.write;
  console.log = (...values: unknown[]) => { stdout += `${values.join(' ')}\n`; };
  try {
    return { exitCode: await main(args), stdout, stderr };
  } finally {
    process.stdout.write = originalStdout;
    process.stderr.write = originalStderr;
    console.log = originalLog;
    process.chdir(originalDirectory);
  }
}

/** FIX-FAKE-CLAUDE: every invocation is logged and answers with a final reply; `invocations` counts them. */
async function withFake<T>(operation: (invocations: () => Promise<number>) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'llm-agent-variant-rules-fake-'));
  const log = join(root, 'invocations.jsonl');
  const responses = join(root, 'responses.json');
  try {
    await writeFile(responses, JSON.stringify([{ stdout: { subtype: 'success', is_error: false, structured_output: { decision: 'stop', output: 'done' } } }]));
    return await withEnvironment({ LLM_CLAUDE_EXECUTABLE: FAKE, FAKE_CLAUDE_RESPONSES: responses, FAKE_CLAUDE_LOG: log }, () => operation(async () => {
      try {
        return (await readFile(log, 'utf8')).split('\n').filter(Boolean).length;
      } catch {
        return 0;
      }
    }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** The number of records in the temporary run store of the command. */
async function storedRecords(places: Places): Promise<number> {
  let count = 0;
  for await (const _entry of RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: places.runs }).iterate()) count += 1;
  return count;
}

/** The names listed under a heading of the agent listing of `llm agent -h`, each with its text. */
function listed(help: string, heading: string): Map<string, string> {
  const lines = help.split('\n');
  const start = lines.indexOf(heading);
  const entries = new Map<string, string>();
  if (start === -1) return entries;
  for (const line of lines.slice(start + 1)) {
    const entry = /^ {2}(\S+)\s+(.*)$/u.exec(line);
    if (entry === null) break;
    entries.set(entry[1]!, entry[2]!);
  }
  return entries;
}

// ---------------------------------------------------------------------------------------------
// The cases.
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0092-10000000_TC-LIBRARY-REFUSES
test('WI-0092-10000000_TC-LIBRARY-REFUSES runAgent refuses an agent with a breaking variant, whichever variant would be chosen', async () => {
  await withPlaces(async (places) => {
    const agents = [
      { name: 'adds', breaking: 'addsRun', values: { tools: ['run'] }, tools: ['read'], allow: [] as string[] },
      { name: 'drops', breaking: 'noCommands', values: { allowCommands: [] }, tools: ['run'], allow: [places.executable] },
    ];
    for (const agent of agents) {
      const variants = { steady: {}, [agent.breaking]: agent.values };
      for (const policy of [{ type: 'fixed' }, { type: 'split', weights: { steady: 1, [agent.breaking]: 0 } }]) {
        const variantsPath = await defineAgent(places, agent.name, { tools: agent.tools, allow: agent.allow, variants, policy });
        const calls: readonly Partial<RunAgentOptions>[] = [
          {},
          { variant: 'steady' },
          { variant: agent.breaking },
          { variant: agent.breaking, allowCommands: [places.executable], tools: ['run'] },
          { allowCommands: [places.executable], tools: ['read'] },
        ];
        for (const call of calls) {
          const label = `${agent.name} ${policy.type} ${JSON.stringify(call)}`;
          const provider = answering();
          const store = new RecordingStore();
          await assert.rejects(
            runAgent({ agent: agent.name, prompt: 'Go.', workspace: places.workspace, provider, runStore: store, ...call }),
            (error: unknown) => {
              assert.ok(error instanceof LlmFailure, label);
              assert.equal(error.code, 'CONFIGURATION_INVALID', label);
              assert.ok(error.message.includes(variantsPath), `${label}: the message names the variants file: ${error.message}`);
              assert.ok(error.message.includes(`'${agent.breaking}'`), `${label}: the message names the variant: ${error.message}`);
              assert.ok(!error.message.includes('steady'), `${label}: the message names no valid variant: ${error.message}`);
              return true;
            },
            label,
          );
          assert.equal(provider.requests.length, 0, `${label}: the provider receives no request`);
          assert.equal(store.records.length, 0, `${label}: the run store holds no record`);
        }
      }
    }
  });
});

// SDLC-TEST-CASE: WI-0092-10000000_TC-COMMAND-REFUSES
test('WI-0092-10000000_TC-COMMAND-REFUSES llm agent reports a breaking variant as a configuration error', async () => {
  await withPlaces(async (places) => {
    await withFake(async (invocations) => {
      const variantsPath = await defineAgent(places, 'critic', { tools: ['read'], variants: { steady: {}, addsRun: { tools: ['run'] } } });
      for (const extra of [[], ['--variant', 'steady'], ['--variant', 'addsRun'], ['--variant', 'addsRun', '--allow-command', places.executable]]) {
        const args = ['agent', '--agent', 'critic', ...extra, 'Go.'];
        const label = args.join(' ');
        const captured = await run(args, places);
        assert.equal(captured.exitCode, 1, `${label}: ${captured.stderr}`);
        assert.equal(captured.stdout, '', label);
        const document = JSON.parse(captured.stderr) as Json;
        assert.equal(document.status, 'configuration_error', label);
        assert.equal(document.errors.length, 1, label);
        assert.equal(document.errors[0].code, 'CONFIGURATION_INVALID', label);
        const message = String(document.errors[0].message);
        assert.ok(message.includes(variantsPath), `${label}: the message names the variants file: ${message}`);
        assert.ok(message.includes(`'addsRun'`), `${label}: the message names the variant: ${message}`);
      }
      assert.equal(await invocations(), 0, 'no provider call');
      assert.equal(await storedRecords(places), 0, 'no run record');
      // The control: a valid agent reaches the fake CLI and leaves records, so the two counts above can fail.
      await defineAgent(places, 'valid', { tools: ['read'], variants: { steady: {} } });
      const control = await run(['agent', '--agent', 'valid', 'Go.'], places);
      assert.equal(control.exitCode, 0, control.stderr);
      assert.equal(await invocations(), 1, 'the fake CLI logs an invocation');
      assert.ok(await storedRecords(places) > 0, 'the run store holds the records of a run');
    });
  });
});

// SDLC-TEST-CASE: WI-0092-10000000_TC-HELP-UNAVAILABLE
test('WI-0092-10000000_TC-HELP-UNAVAILABLE llm agent -h does not offer an agent with a breaking variant', async () => {
  await withPlaces(async (places) => {
    await defineAgent(places, 'critic', { tools: ['read'], variants: { steady: {}, addsRun: { tools: ['run'] } } });
    await defineAgent(places, 'valid', { tools: ['read'], variants: { steady: {} } });
    const captured = await run(['agent', '-h'], places);
    assert.equal(captured.exitCode, 0, captured.stderr);
    const available = listed(captured.stdout, 'Available agents:');
    assert.deepEqual([...available.keys()], ['valid'], captured.stdout);
    const unavailable = listed(captured.stdout, 'Unavailable agents (invalid definition):');
    assert.deepEqual([...unavailable.keys()], ['critic'], captured.stdout);
    const reason = unavailable.get('critic')!;
    assert.ok(reason.includes('agent.variants.json'), `the reason names the variants file: ${reason}`);
    assert.ok(reason.includes(`'addsRun'`), `the reason names the variant: ${reason}`);
  });
});

// SDLC-TEST-CASE: WI-0092-10000000_TC-VALID-VARIANTS-RUN
test('WI-0092-10000000_TC-VALID-VARIANTS-RUN variants that are valid when applied to the definition run', async () => {
  await withPlaces(async (places) => {
    const { executable } = places;
    await defineAgent(places, 'narrow', {
      tools: ['read'],
      allow: [executable],
      variants: { runs: { tools: ['run'] }, prompted: { systemPromptFile: 'prompted.md' } },
      files: { 'prompted.md': 'The prompt of the variant.\n' },
    });
    await defineAgent(places, 'bare', { tools: ['read'], variants: { ownCommands: { tools: ['run'], allowCommands: [executable] } } });
    await defineAgent(places, 'runner', { tools: ['run'], allow: [executable], variants: { reader: { tools: ['read'], allowCommands: [] } } });
    const cases = [
      { agent: 'narrow', variant: 'runs', tools: ['run_command'], prompt: 'The system prompt of narrow.' },
      { agent: 'narrow', variant: 'prompted', tools: ['read_file'], prompt: 'The prompt of the variant.' },
      { agent: 'bare', variant: 'ownCommands', tools: ['run_command'], prompt: 'The system prompt of bare.' },
      { agent: 'runner', variant: 'reader', tools: ['read_file'], prompt: 'The system prompt of runner.' },
    ];
    for (const expected of cases) {
      const label = `${expected.agent} ${expected.variant}`;
      const provider = answering();
      const result = await runAgent({ agent: expected.agent, variant: expected.variant, prompt: 'Go.', workspace: places.workspace, provider, runStore: new RecordingStore() });
      assert.equal(result.run.stopReason, 'final_answer', label);
      assert.equal(provider.requests.length, 1, label);
      const request = provider.requests[0]!;
      assert.deepEqual((request.toolOptions?.tools ?? []).map((tool) => tool.name), expected.tools, label);
      assert.deepEqual(request.messages.filter((message) => message.role === 'system').map((message) => message.content), [expected.prompt], label);
    }
  });
});

// SDLC-TEST-CASE: WI-0092-10000000_TC-TOOLS-RUN-USAGE
test('WI-0092-10000000_TC-TOOLS-RUN-USAGE llm agent --tools run without an allowlist stays a usage error', async () => {
  await withPlaces(async (places) => {
    await withFake(async (invocations) => {
      await defineAgent(places, 'plain', { tools: ['read'], variants: { steady: {} } });
      for (const extra of [[], ['--agent', 'plain']]) {
        const args = ['agent', ...extra, '--tools', 'run', 'Go.'];
        const label = args.join(' ');
        const captured = await run(args, places);
        assert.equal(captured.exitCode, 2, `${label}: ${captured.stderr}`);
        assert.equal(captured.stdout, '', label);
        assert.ok(captured.stderr.includes('Usage: llm agent'), `${label}: ${captured.stderr}`);
        assert.ok(captured.stderr.includes(RUN_WITHOUT_ALLOWLIST), `${label}: ${captured.stderr}`);
      }
      assert.equal(await invocations(), 0, 'no provider call');
    });
  });
});
