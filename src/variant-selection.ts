import { createHash } from 'node:crypto';
import type { VariantSelectionKind } from './run-record.js';

/** The policy of a request-variants/v2 file. @see schemas/request-variants/v2/request-variants.schema.json */
export type VariantPolicy =
  | { readonly type: 'fixed' }
  | { readonly type: 'split'; readonly weights: Readonly<Record<string, number>> };

export interface VariantChoice {
  readonly name: string;
  readonly selection: VariantSelectionKind;
}

/** The exclusive upper bound of a seed: seeds are integers from 0 up to this value. */
export const SEED_BOUND = 2 ** 32;

/**
 * The position of `seed` in [0, 1): the first 32 bits of the SHA-256 of the seed's decimal text, over 2^32. A pure,
 * platform-independent mixing step, so consecutive seeds are spread evenly and the same seed always gives the same position.
 */
function draw(seed: number): number {
  const digest = createHash('sha256').update(String(seed), 'utf8').digest();
  return digest.readUInt32BE(0) / SEED_BOUND;
}

/**
 * Select the variant of one call. Plain, deterministic code: the same arguments return the same choice, and the
 * randomness of a `split` policy comes only from `seed`.
 *
 * - An explicit choice wins over every policy, also over a weight of 0.
 * - `fixed` selects `defaultName`.
 * - `split` selects one variant that `weights` names, with a probability proportional to its weight, walking the
 *   weights in their declaration order. A variant of weight 0, or one `weights` does not name, is never selected.
 *   The weights are valid: they name declared variants and do not all equal 0.
 */
export function selectVariant(policy: VariantPolicy | undefined, defaultName: string, explicit: string | undefined, seed: number): VariantChoice {
  if (explicit !== undefined) return { name: explicit, selection: 'explicit' };
  if (policy === undefined || policy.type === 'fixed') return { name: defaultName, selection: 'fixed' };
  if (!Number.isInteger(seed) || seed < 0) throw new RangeError('The selection seed must be a non-negative integer.');
  const entries = Object.entries(policy.weights).filter(([, weight]) => weight > 0);
  const total = entries.reduce((sum, [, weight]) => sum + weight, 0);
  if (entries.length === 0) throw new RangeError('A split policy needs a weight greater than 0.');
  const point = draw(seed) * total;
  let cumulative = 0;
  for (const [name, weight] of entries) {
    cumulative += weight;
    if (point < cumulative) return { name, selection: 'split' };
  }
  // Only reached when rounding puts the point at the total: the last variant that has a weight.
  return { name: entries.at(-1)![0], selection: 'split' };
}
