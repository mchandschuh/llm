import { boundedMessage, LlmFailure } from '../errors.js';
import { runEvaluation, type EvaluationResult } from '../eval.js';
import type { RunStore } from '../run-store.js';
import type { OutputWriter } from './output.js';

export interface EvalCommandOptions {
  readonly requestName: string;
  /** The `--variant` names in the order given. */
  readonly variants?: readonly string[];
  /** The `--case` names. */
  readonly cases?: readonly string[];
  readonly requestsDirectory?: string;
  readonly runStore?: RunStore;
  readonly write?: OutputWriter;
  readonly writeError?: OutputWriter;
}

const HEADER = ['variant', 'cases', 'passed', 'rate', 'tokens', 'cost', 'latency_ms'] as const;

/** The evaluation line, the header and one row per variant, in the order run; the columns are aligned with spaces. */
export function evaluationTable(result: EvaluationResult): string {
  const rows: string[][] = [
    [...HEADER],
    ...result.rows.map((row) => [
      row.variant,
      String(row.cases),
      String(row.passed),
      (row.passed / row.cases).toFixed(2),
      String(row.tokens),
      row.cost === null ? 'unknown' : String(row.cost),
      row.latencyMs === null ? '-' : String(row.latencyMs),
    ]),
  ];
  const widths = HEADER.map((_name, column) => Math.max(...rows.map((row) => row[column]!.length)));
  const lines = rows.map((row) => row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column]!))).join('  '));
  return `evaluation ${result.evaluationId}\n${lines.join('\n')}\n`;
}

/**
 * `llm eval`: runs each chosen case against each chosen variant and prints the per-variant table. It exits 0 when
 * every chosen case ran, whatever the grades; a harness error prints one JSON error object on stderr, no table,
 * and exits 1.
 */
export async function runEvalCommand(options: EvalCommandOptions): Promise<number> {
  const write = options.write ?? ((text: string) => process.stdout.write(text));
  const writeError = options.writeError ?? ((text: string) => process.stderr.write(text));
  try {
    const result = await runEvaluation({
      requestName: options.requestName,
      variants: options.variants,
      cases: options.cases,
      requestsDirectory: options.requestsDirectory,
      runStore: options.runStore,
    });
    write(evaluationTable(result));
    return 0;
  } catch (error) {
    const failure = error instanceof LlmFailure
      ? { code: error.code, phase: error.phase, message: boundedMessage(error.message) }
      : { code: 'CONFIGURATION_INVALID', phase: 'configuration', message: boundedMessage(error instanceof Error ? error.message : 'The llm eval command could not be completed.') };
    writeError(`${JSON.stringify({ status: 'configuration_error', errors: [failure] })}\n`);
    return 1;
  }
}
