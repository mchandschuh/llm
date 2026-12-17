import { boundedMessage, LlmFailure } from './errors.js';
import { readConfigurationLayers, type RunStoreConfigResolutionOptions } from './run-store-config.js';
import type { RunRecordContent } from './run-record.js';

/** What a request's run records store of the call: nothing, the constructed parameters, the returned output, or both. */
export type StoreContent = 'none' | 'inputs' | 'outputs' | 'all';

/**
 * The data policy of a request: `storeContent` decides what its run records hold beside the digests, and `redact`
 * lists top-level parameter names that are never stored, whatever `storeContent` says.
 */
export interface DataPolicy {
  readonly storeContent: StoreContent;
  readonly redact?: readonly string[];
}

const STORE_CONTENT_VALUES: readonly string[] = ['none', 'inputs', 'outputs', 'all'];

function policyFailure(where: string, problem: string): LlmFailure {
  return new LlmFailure('CONFIGURATION_INVALID', 'configuration', boundedMessage(`The data policy ${where} is invalid: ${problem}`));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Check a `dataPolicy` value: an object with the required `storeContent` (`none`, `inputs`, `outputs` or `all`) and the
 * optional `redact`, an array of non-empty strings, and no other member. `where` names the place for the message.
 * Throws a CONFIGURATION_INVALID failure for any other value.
 */
export function parseDataPolicy(value: unknown, where: string): DataPolicy {
  if (!isRecord(value)) throw policyFailure(where, 'it must be an object with storeContent and optionally redact.');
  for (const key of Object.keys(value)) {
    if (key !== 'storeContent' && key !== 'redact') throw policyFailure(where, `${JSON.stringify(key)} is not a data policy member; the members are storeContent and redact.`);
  }
  const { storeContent, redact } = value;
  if (typeof storeContent !== 'string' || !STORE_CONTENT_VALUES.includes(storeContent)) {
    throw policyFailure(where, 'storeContent must be one of none, inputs, outputs and all.');
  }
  if (redact !== undefined && (!Array.isArray(redact) || redact.some((name) => typeof name !== 'string' || name === ''))) {
    throw policyFailure(where, 'redact must be an array of non-empty parameter names.');
  }
  return { storeContent: storeContent as StoreContent, ...(redact === undefined ? {} : { redact: [...new Set(redact as string[])] }) };
}

/**
 * The data policy of one request: the `dataPolicy` of its `<request-name>.defaults.json` (`bundlePolicy`), whose
 * `storeContent` is replaced by the entry for `requestName` in the member `dataPolicies` of the last configuration
 * layer that has one (the layers of the run store configuration, a later layer winning), while every name in the bundle's
 * `redact` stays redacted beside the names of that entry's `redact`. `none` without either. Only the entry of this
 * request is checked. Throws a CONFIGURATION_INVALID failure for a policy that has not the shape of `DataPolicy`.
 */
export function resolveDataPolicy(requestName: string, bundlePolicy: unknown, options: RunStoreConfigResolutionOptions = {}): DataPolicy {
  const bundle = bundlePolicy === undefined ? undefined : parseDataPolicy(bundlePolicy, `of the request ${requestName} (dataPolicy in its defaults.json)`);
  let configured: DataPolicy | undefined;
  for (const layer of readConfigurationLayers(options)) {
    const entries = layer.value.dataPolicies;
    if (entries === undefined) continue;
    if (!isRecord(entries)) throw policyFailure(`configuration (${layer.path})`, 'dataPolicies must be an object whose members are request names.');
    if (!Object.hasOwn(entries, requestName)) continue;
    configured = parseDataPolicy(entries[requestName], `of the request ${requestName} (dataPolicies in ${layer.path})`);
  }
  if (configured === undefined) return bundle ?? { storeContent: 'none' };
  const redact = [...new Set([...(bundle?.redact ?? []), ...(configured.redact ?? [])])];
  return { storeContent: configured.storeContent, ...(redact.length === 0 ? {} : { redact }) };
}

/**
 * The `content` of a run record under `policy`: `parameters` under `inputs` and `all` (a copy of the constructed
 * parameters without the redacted names, when they are known), `output` under `outputs` and `all` (when the call returned).
 * Undefined when there is nothing to store, so that the record stays a run-record/v1 or run-record/v2 document.
 */
export function contentUnderPolicy(policy: DataPolicy, parameters: Readonly<Record<string, unknown>> | undefined, output: { readonly value: string | null } | undefined): RunRecordContent | undefined {
  const redacted = new Set(policy.redact ?? []);
  const storesInputs = policy.storeContent === 'inputs' || policy.storeContent === 'all';
  const storesOutput = policy.storeContent === 'outputs' || policy.storeContent === 'all';
  const content: { parameters?: Readonly<Record<string, unknown>>; output?: string | null } = {};
  if (storesInputs && parameters !== undefined) {
    content.parameters = structuredClone(Object.fromEntries(Object.entries(parameters).filter(([name]) => !redacted.has(name))));
  }
  if (storesOutput && output !== undefined) content.output = output.value;
  return Object.keys(content).length === 0 ? undefined : content;
}
