import { writeFile } from 'node:fs/promises';
import { boundedMessage } from '../errors.js';
import { configurationFailure, loadRequestDirectory, locateRequest } from '../request-directory.js';
import { readVariantsFile, variantsFilePath } from '../request-variants.js';
import { resolveRequestDirectories } from '../requests-config.js';
import { resolveVariantDigest } from '../request.js';
import type { OutputWriter } from './output.js';

/** @see schemas/variant-promotion/v1/variant-promotion.schema.json */
const VARIANT_PROMOTION_SCHEMA = 'https://schemas.handschuh.dev/llm/variant-promotion/v1' as const;

export interface VariantPromoteOptions {
  readonly requestName: string;
  readonly variant: string;
  /** One configured request directory to use instead of the configured ones. */
  readonly requestsDirectory?: string;
  readonly write?: OutputWriter;
  readonly writeError?: OutputWriter;
}

/**
 * `llm variant promote <request-name> <variant>`: make `<variant>` the default of the request's variants file, reset a
 * `split` policy to `fixed`, and print the digests of the old default and of `<variant>` as a variant-promotion/v1
 * document. Every failure happens before the file is written and is a configuration_error on stderr with exit 1. The
 * command neither reads nor writes the run store: a promotion changes no variant, so no record changes.
 */
export async function runVariantPromoteCommand(options: VariantPromoteOptions): Promise<number> {
  const write = options.write ?? ((text: string) => process.stdout.write(text));
  const writeError = options.writeError ?? ((text: string) => process.stderr.write(`${text}\n`));
  try {
    const requestsDirectory = options.requestsDirectory
      ?? await locateRequest(await resolveRequestDirectories(), options.requestName);
    const directory = await loadRequestDirectory(requestsDirectory, options.requestName);
    const file = await readVariantsFile(directory);
    if (file === undefined) throw configurationFailure(options.requestName, 'the request declares no variants, so there is no variant to promote.');
    if (!Object.hasOwn(file.variants, options.variant)) {
      throw configurationFailure(options.requestName, `variant '${options.variant}' is not declared. Declared variants: ${Object.keys(file.variants).join(', ')}.`);
    }
    // Both digests are resolved before anything is written, so a variant that cannot be resolved leaves the file as it is.
    const before = { name: file.default, digest: await resolveVariantDigest(directory, file.default) };
    const after = { name: options.variant, digest: await resolveVariantDigest(directory, options.variant) };
    // Member by member in the file's own order: `default` is the promoted variant, a v2 file's `policy` becomes `fixed`, and a
    // request-variants/v1 file, which has no policy, stays a v1 document.
    const promoted = Object.fromEntries(Object.entries(file).map(([member, value]) => [
      member,
      member === 'default' ? options.variant : member === 'policy' ? { type: 'fixed' } : value,
    ]));
    await writeFile(variantsFilePath(directory), `${JSON.stringify(promoted, null, 2)}\n`, 'utf8');
    write(`${JSON.stringify({ schema: VARIANT_PROMOTION_SCHEMA, request: options.requestName, before, after }, null, 2)}\n`);
    return 0;
  } catch (error) {
    const message = boundedMessage(error instanceof Error ? error.message : 'The llm variant promote command could not be completed.');
    writeError(`${JSON.stringify({ status: 'configuration_error', errors: [{ code: 'CONFIGURATION_INVALID', phase: 'configuration', message }] })}\n`);
    return 1;
  }
}
