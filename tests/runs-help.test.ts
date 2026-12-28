import assert from 'node:assert/strict';
import { test } from 'node:test';
import { main } from '../src/cli.js';
import * as args from '../src/cli/arguments.js';

// Helpers only this file uses.

interface Captured {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run `llm` with the given arguments and capture what it prints; the run store is not read by these commands. */
async function run(argv: readonly string[]): Promise<Captured> {
  let stdout = '';
  let stderr = '';
  const originalStdout = process.stdout.write.bind(process.stdout);
  const originalStderr = process.stderr.write.bind(process.stderr);
  const originalLog = console.log;
  process.stdout.write = ((chunk: string | Uint8Array) => { stdout += String(chunk); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => { stderr += String(chunk); return true; }) as typeof process.stderr.write;
  console.log = (...values: unknown[]) => { stdout += `${values.join(' ')}\n`; };
  try {
    const exitCode = await main([...argv]);
    return { exitCode, stdout, stderr };
  } finally {
    process.stdout.write = originalStdout;
    process.stderr.write = originalStderr;
    console.log = originalLog;
  }
}

/** The message of the JSON usage-error envelope that a command writes on stderr. */
function usageErrorMessage(stderr: string): string {
  const envelope = JSON.parse(stderr) as { errors: Array<{ message: string }> };
  return envelope.errors[0]!.message;
}

/** The lines of a help text as they are printed, with the leading spaces of each line removed. */
function trimmedLines(text: string): string[] {
  return text.split('\n').map((line) => line.trimStart());
}

/** The paragraphs of a help text outside its usage block: the usage block ends at the first empty line. */
function paragraphsAfterUsage(text: string): string[][] {
  const lines = text.split('\n');
  const firstEmpty = lines.indexOf('');
  const paragraphs: string[][] = [];
  let current: string[] = [];
  for (const line of lines.slice(firstEmpty + 1)) {
    if (line === '') {
      if (current.length > 0) paragraphs.push(current);
      current = [];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) paragraphs.push(current);
  return paragraphs;
}

// SDLC-TEST-CASE: WI-0083-10000000_TC-HELP-SUMMARY
test('WI-0083-10000000_TC-HELP-SUMMARY llm --help and llm runs -h each print the usage line of llm runs summary', async () => {
  for (const argv of [['--help'], ['runs', '-h']]) {
    const help = await run(argv);
    assert.equal(help.exitCode, 0, `llm ${argv.join(' ')} exits 0`);
    assert.equal(help.stderr, '', `llm ${argv.join(' ')} writes nothing on stderr`);
    const lines = trimmedLines(help.stdout);
    assert.ok(
      lines.some((line) => line.startsWith(args.RUNS_SUMMARY_USAGE)),
      `llm ${argv.join(' ')} prints a line that starts with: ${args.RUNS_SUMMARY_USAGE}`,
    );
  }
});

// SDLC-TEST-CASE: WI-0083-10000000_TC-BY-GROUPINGS
test('WI-0083-10000000_TC-BY-GROUPINGS llm runs -h describes the --by groupings of llm runs summary outside its usage lines', async () => {
  const help = await run(['runs', '-h']);
  assert.equal(help.exitCode, 0);
  const paragraphs = paragraphsAfterUsage(help.stdout).map((paragraph) => paragraph.join('\n'));
  const groupingParagraph = paragraphs.find((text) => text.includes('--by'));
  assert.ok(groupingParagraph !== undefined, 'a paragraph outside the usage block names --by');
  for (const name of ['tag:<key>', 'request', 'variant', 'model', 'provider', 'operation']) {
    assert.ok(groupingParagraph.includes(name), `the --by paragraph names ${name}`);
  }
});

// SDLC-TEST-CASE: WI-0083-10000000_TC-RUNS-USAGE-OPTIONS
test('WI-0083-10000000_TC-RUNS-USAGE-OPTIONS the usage line of llm runs names every option the parser accepts, in llm runs -h and in its usage error', async () => {
  const names = (args as unknown as { RUNS_OPTIONS: readonly string[] }).RUNS_OPTIONS;
  assert.ok(Array.isArray(names) && names.length > 0, 'RUNS_OPTIONS is exported from src/cli/arguments.ts');

  const help = await run(['runs', '-h']);
  assert.equal(help.exitCode, 0);
  const helpUsage = help.stdout.split('\n')[0]!;
  assert.ok(helpUsage.startsWith('Usage: '), 'the first line of llm runs -h is its usage line');

  const failure = await run(['runs', '--unknown-option']);
  assert.equal(failure.exitCode, 2);
  const errorUsage = usageErrorMessage(failure.stderr);
  assert.ok(errorUsage.startsWith('Usage: '), 'the usage error of llm runs begins with its usage line');

  for (const [where, line] of [['llm runs -h', helpUsage], ['the usage error of llm runs', errorUsage]] as const) {
    for (const name of names) {
      const token = new RegExp(`(?<![\\w-])--${name}(?![\\w-])`, 'u');
      assert.ok(token.test(line), `${where} names --${name} in its usage line`);
    }
  }
});

// SDLC-TEST-CASE: WI-0083-10000000_TC-SUMMARY-REFUSED
test('WI-0083-10000000_TC-SUMMARY-REFUSED llm runs summary -h stays a usage error, and the cache-reuse usage line is unchanged', async () => {
  const summary = await run(['runs', 'summary', '-h']);
  assert.equal(summary.exitCode, 2, 'llm runs summary -h exits 2');
  assert.equal(summary.stdout, '', 'llm runs summary -h prints nothing on stdout');
  assert.ok(
    usageErrorMessage(summary.stderr).startsWith('Usage: llm runs summary'),
    'llm runs summary -h prints the usage-error envelope on stderr',
  );

  const cacheReuse = await run(['runs', 'cache-reuse', '--operation', 'a']);
  assert.equal(cacheReuse.exitCode, 2, 'llm runs cache-reuse --operation a exits 2');
  const expectedCacheReuseUsage = 'llm runs cache-reuse [--request <name>] [--variant <digest-or-name>] [--model <m>] [--provider <p>] [--status <s>] [--tag key=value]... [--since <time>] [--until <time>] [--limit <n>] [--export <file>] [--format=table|json]';
  assert.ok(
    usageErrorMessage(cacheReuse.stderr).startsWith(`Usage: ${expectedCacheReuseUsage}`),
    'the usage error of llm runs cache-reuse begins with the cache-reuse usage line as it is before this change',
  );
  assert.ok(!expectedCacheReuseUsage.includes('--operation'), 'the cache-reuse usage line names no --operation');
});
