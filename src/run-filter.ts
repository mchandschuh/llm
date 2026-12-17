import { LlmFailure } from './errors.js';
import type { RunRecord } from './run-record.js';
import type { InvalidRunRecordLine, RunStore } from './run-store.js';

/** The members a run record is matched on. Every given member must match; a record without the member matches none. */
export interface RunFilter {
  /** Equals the `requestName` of the record. */
  readonly requestName?: string;
  /** Equals the `variant.digest` or the `variant.name` of the record. */
  readonly variant?: string;
  readonly model?: string;
  readonly provider?: string;
  readonly status?: string;
  /** Every pair equals the record's `tags` entry of that key. */
  readonly tags?: Readonly<Record<string, string>>;
  /** Inclusive lower bound for the `startedAt` of a record. */
  readonly since?: Date;
  /** Inclusive upper bound for the `startedAt` of a record. */
  readonly until?: Date;
  /** The most records to return, a positive integer; the newest ones are kept. */
  readonly limit?: number;
}

/** The records a filter selects, newest first, and every invalid line the store reported. */
export interface RunSelection {
  readonly runs: readonly RunRecord[];
  /** Every invalid-line entry the store yielded, whatever the filter and the limit. */
  readonly invalid: readonly InvalidRunRecordLine[];
}

function matches(record: RunRecord, filter: RunFilter): boolean {
  if (filter.requestName !== undefined && record.requestName !== filter.requestName) return false;
  if (filter.variant !== undefined && record.variant?.digest !== filter.variant && record.variant?.name !== filter.variant) return false;
  if (filter.model !== undefined && record.model !== filter.model) return false;
  if (filter.provider !== undefined && record.provider !== filter.provider) return false;
  if (filter.status !== undefined && record.status !== filter.status) return false;
  for (const [key, value] of Object.entries(filter.tags ?? {})) {
    if (!Object.prototype.hasOwnProperty.call(record.tags, key) || record.tags[key] !== value) return false;
  }
  return true;
}

/**
 * Read the records of `store` that match `filter`, newest first (descending `startedAt`), at most `filter.limit` of them,
 * together with every invalid line the store reported. `since` and `until` are also the range given to the store.
 * Nothing is written to the store.
 */
export async function selectRuns(store: RunStore, filter: RunFilter = {}): Promise<RunSelection> {
  if (filter.limit !== undefined && (!Number.isSafeInteger(filter.limit) || filter.limit < 1)) {
    throw new LlmFailure('REQUEST_INVALID', 'request', 'The run filter limit must be a positive integer.');
  }
  const range = filter.since !== undefined || filter.until !== undefined
    ? { ...(filter.since === undefined ? {} : { from: filter.since }), ...(filter.until === undefined ? {} : { to: filter.until }) }
    : undefined;
  const found: { readonly record: RunRecord; readonly order: number; readonly time: number }[] = [];
  const invalid: InvalidRunRecordLine[] = [];
  let order = 0;
  for await (const entry of store.iterate(range)) {
    if ('invalid' in entry) {
      invalid.push(entry.invalid);
    } else if (matches(entry.record, filter)) {
      found.push({ record: entry.record, order, time: Date.parse(entry.record.startedAt) });
    }
    order += 1;
  }
  // Newest first; records that started at the same instant keep the later one of the store first.
  found.sort((left, right) => right.time - left.time || right.order - left.order);
  const runs = found.slice(0, filter.limit ?? found.length).map((entry) => entry.record);
  return { runs, invalid };
}

const RELATIVE_TIME = /^([1-9][0-9]*)([smhdw])$/u;
const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})?)?$/u;
const UNIT_MS: Readonly<Record<string, number>> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

function isoTime(text: string): Date | undefined {
  const match = ISO_TIME.exec(text);
  if (match === null) return undefined;
  const [year, month, day, hour, minute, second] = [match[1], match[2], match[3], match[4] ?? '0', match[5] ?? '0', match[6] ?? '0'].map(Number) as [number, number, number, number, number, number];
  const millis = match[7] === undefined ? 0 : Number(match[7].padEnd(3, '0').slice(0, 3));
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, millis);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  const offset = match[8];
  if (offset !== undefined && offset !== 'Z') {
    const offsetHours = Number(offset.slice(1, 3));
    const offsetMinutes = Number(offset.slice(4, 6));
    if (offsetHours > 23 || offsetMinutes > 59) return undefined;
    const shift = (offsetHours * 60 + offsetMinutes) * 60_000;
    return new Date(date.getTime() - (offset.startsWith('-') ? -shift : shift));
  }
  return date;
}

/**
 * The instant a time text names: an ISO 8601 date or timestamp (UTC when it has no offset), or a relative duration, a
 * positive integer and one unit of `s`, `m`, `h`, `d` or `w`, as `now` minus that duration. Undefined for any other text.
 */
export function parseRunTime(text: string, now: Date): Date | undefined {
  const relative = RELATIVE_TIME.exec(text);
  if (relative !== null) {
    const time = now.getTime() - Number(relative[1]) * UNIT_MS[relative[2]!]!;
    return Number.isFinite(time) && !Number.isNaN(new Date(time).getTime()) ? new Date(time) : undefined;
  }
  return isoTime(text);
}
