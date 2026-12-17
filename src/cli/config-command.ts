import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { complete } from '../complete.js';
import { recordInvocationFailure, type RunStore } from '../run-store.js';
import type { LlmChatMessage, LlmProvider, LlmRequest } from '../types.js';
import { debugSink, printInputError, printResponse, type OutputWriter } from './output.js';
import type { ResponseFormat } from './arguments.js';

/** What the run record of the call takes from the command line: its tags and, for callers that inject one, its store. */
export interface ConfigCommandRecording {
  readonly tags?: Readonly<Record<string, string>>;
  readonly runStore?: RunStore;
}

export async function runConfigCommand(requestPath: string, debug: boolean, format: ResponseFormat = 'raw', provider?: LlmProvider, write?: OutputWriter, writeError?: OutputWriter, recording: ConfigCommandRecording = {}): Promise<number> {
  const configurationFilePath = resolve(process.cwd(), requestPath);
  let request: LlmRequest;
  try {
    request = JSON.parse(await readFile(configurationFilePath, 'utf8')) as LlmRequest;
  } catch {
    // The request never reached `complete`, so this command records the call.
    await recordInvocationFailure({ status: 'input_invalid', errorCodes: ['REQUEST_INVALID'], tags: recording.tags, runStore: recording.runStore });
    return printInputError(writeError);
  }
  try {
    let rawOutput: string | undefined;
    const messageSink = (message: LlmChatMessage): void => {
      if (message.role === 'assistant' && message.content !== null) rawOutput = message.content;
    };
    const result = await complete(request, { configurationFilePath, debug: debugSink(debug), provider, messageSink, tags: recording.tags, runStore: recording.runStore });
    return printResponse(result, format, rawOutput, write, writeError);
  } catch {
    return printInputError(writeError);
  }
}