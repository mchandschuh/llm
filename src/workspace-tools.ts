import { realpathSync, statSync, type Stats } from 'node:fs';
import { lstat, open, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ToolCall, ToolDefinition, ToolInvoker } from './types.js';

const DEFAULT_MAX_READ_BYTES = 65536;

export interface WorkspaceToolsOptions {
  /** The existing directory every tool path is resolved in and confined to. */
  readonly root: string;
  /** The most bytes of a file `read_file` returns; 65536 when omitted. */
  readonly maxReadBytes?: number;
}

export interface WorkspaceTools {
  readonly tools: readonly ToolDefinition[];
  readonly invoker: ToolInvoker;
}

interface Roots {
  /** The root as the caller named it, made absolute. */
  readonly given: string;
  /** The root with every symlink resolved. */
  readonly real: string;
}

interface Target {
  /** An absolute path inside the real root with no symlink in its existing part. */
  readonly path: string;
  /** Undefined when nothing exists at the path. */
  readonly stats: Stats | undefined;
}

function definition(name: string, description: string, parameters: readonly string[]): ToolDefinition {
  const properties = Object.fromEntries(parameters.map((parameter) => [parameter, { type: 'string' }]));
  return { name, description, inputSchema: JSON.stringify({ type: 'object', additionalProperties: false, required: parameters, properties }) };
}

function definitions(maxReadBytes: number): ToolDefinition[] {
  return [
    definition('read_file', `Read a UTF-8 text file in the workspace. Returns { content, truncated }: at most ${maxReadBytes} bytes of the file, with truncated true when content is not the whole file.`, ['path']),
    definition('write_file', 'Create or replace a UTF-8 text file in the workspace; its directory must exist. Returns { bytes }, the size written.', ['path', 'content']),
    definition('list_directory', 'List a directory in the workspace ("." is the workspace root). Returns { entries: [{ name, type }] } with type "file", "directory" or "other".', ['path']),
    definition('edit_file', 'Replace the one occurrence of oldText with newText in a file in the workspace. Fails and changes nothing when oldText is empty, does not occur or occurs more than once. Returns { bytes }, the new size of the file.', ['path', 'oldText', 'newText']),
  ];
}

function isWithin(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot);
}

/**
 * Resolves a tool path inside the root, or throws. The path is normalized
 * first, then walked one component at a time with `lstat`, so a symlink is
 * followed only when its real path exists and is inside the root; a link to a
 * missing target is never taken for a file that can be created.
 */
async function resolveTarget(roots: Roots, requested: string): Promise<Target> {
  const outside = () => new Error(`path is outside the workspace: ${JSON.stringify(requested)}`);
  let candidate = resolve(roots.real, requested);
  if (isAbsolute(requested) && !isWithin(roots.real, candidate) && isWithin(roots.given, candidate)) {
    candidate = resolve(roots.real, relative(roots.given, candidate));
  }
  if (!isWithin(roots.real, candidate)) throw outside();

  const segments = relative(roots.real, candidate).split(sep).filter((segment) => segment !== '');
  let path = roots.real;
  let stats = await lstat(path);
  for (const [index, segment] of segments.entries()) {
    const next = join(path, segment);
    try {
      stats = await lstat(next);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return { path: join(path, ...segments.slice(index)), stats: undefined };
    }
    if (!stats.isSymbolicLink()) {
      path = next;
      continue;
    }
    try {
      path = await realpath(next);
    } catch {
      throw new Error(`path goes through a symbolic link that cannot be resolved: ${JSON.stringify(requested)}`);
    }
    if (!isWithin(roots.real, path)) throw outside();
    stats = await lstat(path);
  }
  return { path, stats };
}

function missing(): NodeJS.ErrnoException {
  return Object.assign(new Error('missing'), { code: 'ENOENT' });
}

function assertRegularFile(stats: Stats): void {
  // Opening a FIFO or a device can block the call for ever.
  if (!stats.isFile()) throw Object.assign(new Error('not a regular file'), { code: stats.isDirectory() ? 'EISDIR' : 'NOT_A_FILE' });
}

async function readCapped(target: Target, maxReadBytes: number): Promise<{ content: string; truncated: boolean }> {
  if (!target.stats) throw missing();
  assertRegularFile(target.stats);
  const handle = await open(target.path, 'r');
  const chunks: Buffer[] = [];
  try {
    // One byte more than the cap shows whether the file is longer than it.
    let length = 0;
    while (length <= maxReadBytes) {
      const chunk = Buffer.alloc(Math.min(DEFAULT_MAX_READ_BYTES, maxReadBytes + 1 - length));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      length += bytesRead;
    }
  } finally {
    await handle.close();
  }
  const bytes = Buffer.concat(chunks);
  let truncated = bytes.length > maxReadBytes;
  // In streaming mode the decoder holds back a character that the cap cut in two.
  let content = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(0, maxReadBytes), { stream: truncated });
  // Each byte that is not UTF-8 decodes to U+FFFD, which is three bytes long.
  if (Buffer.byteLength(content) > maxReadBytes) {
    let size = 0;
    let end = 0;
    for (const character of content) {
      size += Buffer.byteLength(character);
      if (size > maxReadBytes) break;
      end += character.length;
    }
    content = content.slice(0, end);
    truncated = true;
  }
  return { content, truncated };
}

/** Works on bytes, so that everything around the replaced occurrence is kept as it is. */
async function editFile(target: Target, oldText: string, newText: string): Promise<{ bytes: number }> {
  if (oldText === '') throw new Error('oldText must not be empty');
  if (!target.stats) throw missing();
  assertRegularFile(target.stats);
  const content = await readFile(target.path);
  const search = Buffer.from(oldText);
  const at = content.indexOf(search);
  if (at === -1) throw new Error('oldText does not occur in the file');
  // Searching from the next byte also finds an occurrence that overlaps the first.
  if (content.indexOf(search, at + 1) !== -1) throw new Error('oldText occurs more than once in the file');
  const edited = Buffer.concat([content.subarray(0, at), Buffer.from(newText), content.subarray(at + search.length)]);
  await writeFile(target.path, edited);
  return { bytes: edited.length };
}

async function perform(call: ToolCall, roots: Roots, maxReadBytes: number): Promise<unknown> {
  const argument = (name: string): string => {
    const value = call.arguments[name];
    if (typeof value !== 'string') throw new Error(`argument ${name} must be a string`);
    return value;
  };
  switch (call.name) {
    case 'read_file':
      return readCapped(await resolveTarget(roots, argument('path')), maxReadBytes);
    case 'write_file': {
      const path = argument('path');
      const content = argument('content');
      const target = await resolveTarget(roots, path);
      if (target.stats) assertRegularFile(target.stats);
      await writeFile(target.path, content);
      return { bytes: Buffer.byteLength(content) };
    }
    case 'list_directory': {
      const target = await resolveTarget(roots, argument('path'));
      const entries = await readdir(target.path, { withFileTypes: true });
      return {
        entries: entries
          .map((entry) => ({ name: entry.name, type: entry.isFile() ? 'file' : entry.isDirectory() ? 'directory' : 'other' }))
          .sort((left, right) => (left.name < right.name ? -1 : 1)),
      };
    }
    case 'edit_file': {
      const path = argument('path');
      const oldText = argument('oldText');
      const newText = argument('newText');
      return editFile(await resolveTarget(roots, path), oldText, newText);
    }
    default:
      throw new Error('unknown tool');
  }
}

const FAILURES: Readonly<Record<string, string>> = {
  ENOENT: 'the file or directory does not exist',
  ENOTDIR: 'not a directory',
  EISDIR: 'it is a directory',
  NOT_A_FILE: 'not a regular file',
  EACCES: 'permission denied',
  EPERM: 'permission denied',
};

/** The message goes to the model: it names the requested path, never the resolved one or the root's location. */
function toolError(call: ToolCall, error: unknown): Error {
  const code = (error as NodeJS.ErrnoException).code;
  const reason = code === undefined ? (error as Error).message : FAILURES[code] ?? `the operation failed (${code})`;
  const path = call.arguments.path;
  return new Error(`${call.name}${typeof path === 'string' ? ` ${JSON.stringify(path)}` : ''}: ${reason}`);
}

function openRoot(root: string): Roots {
  if (typeof root !== 'string' || root === '') throw new Error('root must be a non-empty path');
  const given = resolve(root);
  let real: string;
  try {
    real = realpathSync(given);
    if (!statSync(real).isDirectory()) throw new Error('not a directory');
  } catch {
    throw new Error(`root is not an existing directory: ${root}`);
  }
  return { given, real };
}

/**
 * The `read_file`, `write_file`, `list_directory` and `edit_file` tool
 * definitions and a ToolInvoker that performs them inside one workspace root.
 * A tool error is a rejected `invoke`. The invoker runs one call at a time, so
 * parallel calls on the same file do not overwrite each other.
 *
 * The sandbox checks paths when a call runs. It does not protect against
 * another process that changes the workspace during a call, or against a hard
 * link in the workspace to a file outside it.
 */
export function createWorkspaceTools(options: WorkspaceToolsOptions): WorkspaceTools {
  const maxReadBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;
  if (!Number.isSafeInteger(maxReadBytes) || maxReadBytes < 1) throw new Error('maxReadBytes must be a positive integer');
  const roots = openRoot(options.root);
  let previous: Promise<unknown> = Promise.resolve();
  return {
    tools: definitions(maxReadBytes),
    invoker: {
      invoke(call) {
        const result = previous.then(() => perform(call, roots, maxReadBytes)).catch((error: unknown) => {
          throw toolError(call, error);
        });
        previous = result.catch(() => undefined);
        return result;
      },
    },
  };
}
