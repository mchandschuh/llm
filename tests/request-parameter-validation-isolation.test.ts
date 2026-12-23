import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { materializeParameterFiles, type PreparedReferenceFiles } from '../src/request-parameter-files.js';
import type { InlineJsonSchema } from '../src/types.js';
import { assertNoParameterContentDirectoryLeft, withTemporaryDirectory } from './support/parameter-content-directories.js';

// Each test uses a directory of its own as the stand-in for the machine's shared temporary directory, so that the
// matching directories it creates and removes cannot disturb another test run.
const STAND_IN_PREFIX = 'llm-parameter-check-stand-in-';

// SDLC-TEST-CASE: WI-0060-10000000_TC-FOREIGN-DIRECTORIES
test('WI-0060-10000000_TC-FOREIGN-DIRECTORIES another process\'s parameter-file directories do not change the result of the check', async () => {
  await withTemporaryDirectory(STAND_IN_PREFIX, async (standIn) => {
    const earlier = await mkdtemp(join(standIn, 'llm-request-parameter-files-'));
    let later = '';
    await assertNoParameterContentDirectoryLeft(async () => {
      // The other process works in the directory that was in force when the check started.
      later = await mkdtemp(join(standIn, 'llm-request-parameter-files-'));
      await rm(earlier, { recursive: true });
    });
    assert.deepEqual(await readdir(standIn), [basename(later)]);
    assert.equal(process.env.TMPDIR, standIn);
  });
});

// SDLC-TEST-CASE: WI-0060-10000000_TC-LEFT-DIRECTORY-DETECTED
test('WI-0060-10000000_TC-LEFT-DIRECTORY-DETECTED a parameter-file directory the library leaves behind still fails the check', async () => {
  const schema: InlineJsonSchema = {
    type: 'object',
    properties: {
      content: { type: 'string', 'x-llm-req-parameter': { file: { mode: 'content', name: 'content.txt', type: 'text/plain', purpose: 'Content.' } } },
    },
  };
  await withTemporaryDirectory(STAND_IN_PREFIX, async (standIn) => {
    let prepared: PreparedReferenceFiles | undefined;
    await assert.rejects(
      () => assertNoParameterContentDirectoryLeft(async () => {
        prepared = await materializeParameterFiles(schema, { content: 'text' });
      }),
      assert.AssertionError,
    );
    assert.equal(prepared?.files.length, 1);
    await rm(prepared.temporaryRoot!, { recursive: true, force: true });
    assert.equal(process.env.TMPDIR, standIn);
  });
});
