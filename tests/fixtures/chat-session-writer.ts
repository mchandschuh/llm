/**
 * A writer of chat sessions in a process of its own, for tests/session-save-conflict.test.ts. Its one argument is a
 * `WriterTask` as JSON, and it prints a `WriterReport` as one line of JSON.
 *
 * A `call` task makes one save and counts every file operation of that call, whichever function of node:fs or
 * node:fs/promises the store uses. Before the chosen operation the whole process is held, as a paused one, or kills
 * itself. Files in the `control` directory, outside the store root, say that it is held and let it continue.
 */
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

export type WriterTask =
  | {
    readonly mode: 'turns';
    readonly rootDirectory: string;
    readonly chatId: string;
    readonly control: string;
    readonly writer: string;
    readonly turns: number;
  }
  | {
    readonly mode: 'call';
    readonly rootDirectory: string;
    readonly chatId: string;
    readonly control: string;
    readonly call: 'save' | 'saveIfUnchanged' | 'create';
    readonly action: 'hold' | 'kill';
    /** The number of the operation, the operation that replaces the session file, or after the call has returned. */
    readonly at: number | 'replace' | 'after';
  };

export interface HeldOperation {
  readonly operation: string;
  /** Whether the call had read the session file before. */
  readonly checked: boolean;
  /** Whether the operation replaces or creates the session file. */
  readonly replacement: boolean;
}

export type WriterReport =
  | { readonly outcome: 'resolved' }
  | { readonly outcome: 'rejected'; readonly name: string; readonly reason?: string; readonly message: string };

type Functions = Record<string, unknown>;

const task = JSON.parse(process.argv[2]!) as WriterTask;
const sessionFile = join(task.rootDirectory, `${task.chatId}.json`);
const fs = createRequire(import.meta.url)('node:fs') as Functions & typeof import('node:fs');
const { existsSync, renameSync, writeFileSync } = fs;

/** Block the whole process until `name` appears in the control directory. */
function waitFor(name: string): void {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 60_000;
  while (!existsSync(join(task.control, name))) {
    if (Date.now() > deadline) process.exit(3);
    Atomics.wait(cell, 0, 0, 5);
  }
}

function report(name: string, value: unknown): void {
  writeFileSync(join(task.control, `${name}.part`), JSON.stringify(value));
  renameSync(join(task.control, `${name}.part`), join(task.control, name));
}

let armed = false;
let inside = false;
let count = 0;
let checked = false;

function replaces(operation: string, args: readonly unknown[]): boolean {
  if (/^(rename|link|symlink|copyFile|cp)(Sync)?$/u.test(operation)) return args[1] === sessionFile;
  if (args[0] !== sessionFile) return false;
  if (/^open(Sync)?$/u.test(operation)) return /[wa+]/u.test(String(args[1] ?? 'r'));
  return /^(writeFile|appendFile|truncate|createWriteStream)(Sync)?$/u.test(operation);
}

function beforeOperation(operation: string, args: readonly unknown[]): void {
  if (!armed || inside || task.mode !== 'call') return;
  inside = true;
  try {
    count += 1;
    const replacement = replaces(operation, args);
    if (task.at === count || (task.at === 'replace' && replacement)) {
      armed = false;
      if (task.action === 'kill') {
        process.kill(process.pid, 'SIGKILL');
        waitFor('never');
      }
      report('held', { operation, checked, replacement } satisfies HeldOperation);
      waitFor('go');
      armed = true;
    }
    if (/^readFile(Sync)?$/u.test(operation) && args[0] === sessionFile) checked = true;
  } finally {
    inside = false;
  }
}

function counted(value: (...args: unknown[]) => unknown, operation: string, path?: unknown): (...args: unknown[]) => unknown {
  return Object.assign(function (this: unknown, ...args: unknown[]) {
    beforeOperation(operation, path === undefined ? args : [path, ...args]);
    return value.apply(this, args);
  }, value);
}

/** Count the calls of every function of node:fs and node:fs/promises, those of an opened file handle included. */
function countFileOperations(): void {
  for (const target of [fs as Functions, fs.promises as unknown as Functions]) {
    for (const [name, value] of Object.entries(target)) {
      if (typeof value !== 'function' || /^[A-Z_]/u.test(name)) continue;
      target[name] = counted(value as (...args: unknown[]) => unknown, name);
    }
  }
  const promises = fs.promises as unknown as Functions;
  const open = promises.open as (...args: unknown[]) => Promise<object>;
  promises.open = async (...args: unknown[]) => {
    const handle = await open(...args) as Functions;
    for (const name of Object.getOwnPropertyNames(Object.getPrototypeOf(handle))) {
      const value = handle[name];
      if (name !== 'constructor' && typeof value === 'function') handle[name] = counted((value as (...inner: unknown[]) => unknown).bind(handle), `handle.${name}`, args[0]);
    }
    return handle;
  };
  syncBuiltinESMExports();
}

async function main(): Promise<void> {
  if (task.mode === 'call') countFileOperations();
  const { ChatSessionStoreFactory } = await import('../../src/chat-session-store.js');
  const store = ChatSessionStoreFactory.createChatSessionStore({ type: 'tempFile', rootDirectory: task.rootDirectory });
  const request = { schema: 'https://schemas.handschuh.dev/llm/request/v1', task: 'Write.', systemPrompt: 'Be brief.' } as const;

  if (task.mode === 'turns') {
    report(`ready-${task.writer}`, true);
    waitFor('go');
    for (let turn = 0; turn < task.turns; turn += 1) {
      for (;;) {
        const loaded = await store.load(task.chatId);
        const history = [...(loaded?.history ?? []), { role: 'user' as const, content: `${task.writer}-${turn}` }];
        try {
          await store.saveIfUnchanged!({ chatId: task.chatId, request, history }, loaded);
          break;
        } catch (error) {
          if (!(error instanceof Error && error.name === 'ChatSessionConflictError')) throw error;
        }
      }
    }
    process.stdout.write(`${JSON.stringify({ outcome: 'resolved' } satisfies WriterReport)}\n`);
    return;
  }

  const loaded = task.call === 'create' ? undefined : await store.load(task.chatId);
  const session = { chatId: task.chatId, request, history: [{ role: 'user' as const, content: 'child' }] };
  let result: WriterReport = { outcome: 'resolved' };
  armed = true;
  try {
    if (task.call === 'save') await store.save(session);
    else await store.saveIfUnchanged!(session, loaded);
  } catch (error) {
    const { name, reason, message } = error as Error & { reason?: string };
    result = { outcome: 'rejected', name, message, ...(reason === undefined ? {} : { reason }) };
  }
  armed = false;
  if (task.at === 'after' && task.action === 'kill') {
    process.kill(process.pid, 'SIGKILL');
    waitFor('never');
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

await main();
