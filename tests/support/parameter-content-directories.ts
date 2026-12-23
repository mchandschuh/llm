// The check that an action leaves no parameter content directory behind (`materializeParameterFiles` creates
// `llm-request-parameter-files-*` directories in the temporary directory), shared by the tests that use it.
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// `os.tmpdir()` reads TMPDIR, then TMP and TEMP, on Linux, and TEMP, then TMP, on Windows.
const TEMPORARY_DIRECTORY_VARIABLES = ['TMPDIR', 'TMP', 'TEMP'] as const;

/** Runs `run` with `os.tmpdir()` naming a new empty directory, then restores the environment and removes it. */
export async function withTemporaryDirectory(prefix: string, run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  const previous = TEMPORARY_DIRECTORY_VARIABLES.map((name) => [name, process.env[name]] as const);
  for (const name of TEMPORARY_DIRECTORY_VARIABLES) process.env[name] = directory;
  try {
    await run(directory);
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(directory, { recursive: true, force: true });
  }
}

async function contentDirectories(directory: string): Promise<readonly string[]> {
  return (await readdir(directory)).filter((name) => name.startsWith('llm-request-parameter-files-')).sort();
}

/**
 * Asserts that `action` leaves no new parameter content directory. The action runs with a temporary directory of its
 * own, so directories that other processes create or remove while it runs do not change the result. The environment
 * is process-wide: the action must not run beside other work of this process that reads the temporary directory.
 */
export async function assertNoParameterContentDirectoryLeft(action: () => Promise<unknown>, message?: string): Promise<void> {
  await withTemporaryDirectory('llm-parameter-content-check-', async (directory) => {
    await action();
    assert.deepEqual(await contentDirectories(directory), [], message);
  });
}
