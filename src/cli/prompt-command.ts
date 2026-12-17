import { complete } from '../complete.js';
import type { RunStore } from '../run-store.js';
import type { LlmChatMessage, LlmProvider, LlmRequest } from '../types.js';
import { debugSink, printInputError, printResponse, type OutputWriter } from './output.js';
import type { ResponseFormat } from './arguments.js';

export interface PromptCommandOptions {
  readonly prompt: string;
  readonly debug: boolean;
  readonly format?: ResponseFormat;
  readonly provider?: LlmProvider;
  /** Tags for the run record of the call (`--tag key=value`). */
  readonly tags?: Readonly<Record<string, string>>;
  readonly runStore?: RunStore;
  readonly write?: OutputWriter;
  readonly writeError?: OutputWriter;
}

export async function runPromptCommand(options: PromptCommandOptions): Promise<number> {
  const request: LlmRequest = {
    schema: 'https://schemas.handschuh.dev/llm/request/v1',
    task: options.prompt,
    systemPrompt: 'Respond helpfully and concisely.',
  };
  try {
    let rawOutput: string | undefined;
    const messageSink = (message: LlmChatMessage): void => {
      if (message.role === 'assistant' && message.content !== null) rawOutput = message.content;
    };
    const result = await complete(request, { debug: debugSink(options.debug), provider: options.provider, messageSink, tags: options.tags, runStore: options.runStore });
    return printResponse(result, options.format ?? 'raw', rawOutput, options.write, options.writeError);
  } catch {
    return printInputError(options.writeError);
  }
}