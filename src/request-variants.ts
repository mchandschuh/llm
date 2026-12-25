import { randomInt } from 'node:crypto';
import { resolve } from 'node:path';
import {
  configurationFailure,
  parseObject,
  parseSchemaObject,
  readAsset,
  type LoadedRequestDirectory,
  type RequestAsset,
  type RequestDirectoryAssets,
  type RequestTaskAsset,
} from './request-directory.js';
import { requestVariantsProblems, requestVariantsVersion } from './schema.js';
import type { VariantSelectionKind } from './run-record.js';
import { SEED_BOUND, selectVariant, type VariantPolicy } from './variant-selection.js';
import type { RequestSettingsOverrides, ToolDefinition, ToolOptions } from './types.js';

/** @see schemas/request-variants/v1/request-variants.schema.json */
export const REQUEST_VARIANTS_SCHEMA = 'https://schemas.handschuh.dev/llm/request-variants/v1' as const;

/** The members of one variant of `<request-name>.variants.json`, all optional. */
interface VariantDefinition {
  readonly promptFile?: string;
  readonly systemPromptFile?: string;
  readonly outputSchemaFile?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly thinking?: RequestSettingsOverrides['thinking'];
  readonly tools?: readonly ToolDefinition[];
  readonly limits?: {
    readonly maxFailedAttempts?: number;
    readonly maxIterations?: number;
    readonly maxToolRounds?: number;
    readonly maxToolCalls?: number;
    /** Only in a request-variants/v3 file. */
    readonly maxProviderRetries?: number;
    /** Only in a request-variants/v3 file. */
    readonly maxCorrectionRounds?: number;
  };
}

/** @see schemas/request-variants/v2/request-variants.schema.json */
export const REQUEST_VARIANTS_V2_SCHEMA = 'https://schemas.handschuh.dev/llm/request-variants/v2' as const;

/** @see schemas/request-variants/v3/request-variants.schema.json */
export const REQUEST_VARIANTS_V3_SCHEMA = 'https://schemas.handschuh.dev/llm/request-variants/v3' as const;

/**
 * A variants file: request-variants/v1, request-variants/v2 with its `policy`, or request-variants/v3, which is v2
 * with the two attempt limits. A v1 file selects as `fixed` does.
 */
export interface VariantsFile {
  readonly schema: typeof REQUEST_VARIANTS_SCHEMA | typeof REQUEST_VARIANTS_V2_SCHEMA | typeof REQUEST_VARIANTS_V3_SCHEMA;
  readonly default: string;
  readonly variants: Readonly<Record<string, VariantDefinition>>;
  readonly policy?: VariantPolicy;
}

/** The variant a request resolves to, applied to the assets and settings of its bundle. */
export interface ChosenVariant {
  readonly name: string;
  /** How the name was chosen: `explicit` for the caller's choice, otherwise the type of the policy (`fixed` for a v1 file). */
  readonly selection: VariantSelectionKind;
  /** The bundle's assets, with the files the variant names in place of the assets they replace. */
  readonly assets: RequestDirectoryAssets;
  /** The settings the variant overrides: they lie between defaults.json and the caller's explicit settings. */
  readonly settings: RequestSettingsOverrides;
  /** Present when the variant gives tools or a tool limit; never has `autoInvoke`. */
  readonly toolOptions?: ToolOptions;
}

const VARIANTS_ASSET = 'variants';

function declared(variants: Readonly<Record<string, VariantDefinition>>): string {
  return Object.keys(variants).join(', ');
}

/** The path of the variants file of a loaded bundle, whether or not it exists. */
export function variantsFilePath(loaded: LoadedRequestDirectory): string {
  return resolve(loaded.requestDirectory, `${loaded.requestName}.variants.json`);
}

/**
 * Read and validate the variants file against the version its `schema` names (request-variants/v1 unless it names v2 or v3);
 * absent when the bundle has none. A `split` policy must be able to select: it names declared variants only, and its weights do not sum to 0.
 */
export async function readVariantsFile(loaded: LoadedRequestDirectory): Promise<VariantsFile | undefined> {
  const { requestName } = loaded;
  const path = variantsFilePath(loaded);
  const source = await readAsset(requestName, path, VARIANTS_ASSET, false);
  if (source === undefined) return undefined;
  const value = parseObject(requestName, VARIANTS_ASSET, source);
  const problems = requestVariantsProblems(value);
  if (problems.length > 0) {
    throw configurationFailure(requestName, `the variants asset does not satisfy request-variants/${requestVariantsVersion(value)}: ${problems.join('; ')}.`);
  }
  const file = value as unknown as VariantsFile;
  if (!Object.hasOwn(file.variants, file.default)) {
    throw configurationFailure(requestName, `the variants asset names the default variant '${file.default}', which it does not declare. Declared variants: ${declared(file.variants)}.`);
  }
  if (file.policy?.type === 'split') {
    const weights = Object.entries(file.policy.weights);
    const undeclared = weights.map(([name]) => name).filter((name) => !Object.hasOwn(file.variants, name));
    if (undeclared.length > 0) {
      throw configurationFailure(requestName, `the split policy of the variants asset gives a weight to ${undeclared.map((name) => `'${name}'`).join(', ')}, which it does not declare. Declared variants: ${declared(file.variants)}.`);
    }
    if (weights.every(([, weight]) => weight === 0)) {
      throw configurationFailure(requestName, 'the split policy of the variants asset has only weights of 0, so it cannot select a variant.');
    }
  }
  for (const [name, variant] of Object.entries(file.variants)) {
    const names = (variant.tools ?? []).map((tool) => tool.name);
    if (new Set(names).size !== names.length) {
      throw configurationFailure(requestName, `variant '${name}' declares two tools with the same name.`);
    }
  }
  return file;
}

/** The variant's tools and tool limits as the request's `toolOptions`, or nothing when it gives none. */
function toolOptionsOf(variant: VariantDefinition): ToolOptions | undefined {
  const { tools, limits } = variant;
  if (tools === undefined && limits?.maxToolRounds === undefined && limits?.maxToolCalls === undefined) return undefined;
  return {
    ...(tools === undefined ? {} : { tools }),
    ...(limits?.maxToolRounds === undefined ? {} : { maxRounds: limits.maxToolRounds }),
    ...(limits?.maxToolCalls === undefined ? {} : { maxCalls: limits.maxToolCalls }),
  };
}

/**
 * Choose the variant of one loaded bundle: `requested`, which always wins, otherwise the one the file's policy selects
 * (`default` for `fixed` and for a request-variants/v1 file, a weighted draw with a new random seed for `split`). A bundle without
 * a variants file resolves to nothing, and fails when a variant is requested for it. The variants file and the
 * files of the chosen variant are read here, when the request is resolved, never when a bundle is merely loaded.
 */
export async function chooseRequestVariant(loaded: LoadedRequestDirectory, requested: string | undefined): Promise<ChosenVariant | undefined> {
  const { requestName, requestDirectory, assets } = loaded;
  const file = await readVariantsFile(loaded);
  if (file === undefined) {
    if (requested === undefined) return undefined;
    throw configurationFailure(requestName, `variant '${requested}' is not declared; the request declares no variants.`);
  }
  const { name, selection } = selectVariant(file.policy, file.default, requested, randomInt(SEED_BOUND));
  if (!Object.hasOwn(file.variants, name)) {
    throw configurationFailure(requestName, `variant '${name}' is not declared. Declared variants: ${declared(file.variants)}.`);
  }
  const variant = file.variants[name]!;
  const where = (member: string, fileName: string): string => `${member} '${fileName}' of variant '${name}'`;
  const load = (fileName: string) => resolve(requestDirectory, fileName);

  let task: RequestTaskAsset = assets.task;
  if (variant.promptFile !== undefined) {
    const path = load(variant.promptFile);
    const source = (await readAsset(requestName, path, where('promptFile', variant.promptFile), true))!;
    task = assets.task.kind === 'json'
      ? { kind: 'json', path, value: parseObject(requestName, where('promptFile', variant.promptFile), source) }
      : { kind: 'prompt', path, value: source };
  }
  let systemPrompt: RequestAsset<string> | undefined = assets.systemPrompt;
  if (variant.systemPromptFile !== undefined) {
    const path = load(variant.systemPromptFile);
    systemPrompt = { path, value: (await readAsset(requestName, path, where('systemPromptFile', variant.systemPromptFile), true))! };
  }
  let outputSchema = assets.outputSchema;
  if (variant.outputSchemaFile !== undefined) {
    const path = load(variant.outputSchemaFile);
    const source = (await readAsset(requestName, path, where('outputSchemaFile', variant.outputSchemaFile), true))!;
    outputSchema = { path, value: parseSchemaObject(requestName, where('outputSchemaFile', variant.outputSchemaFile), path, source) };
  }

  const { limits } = variant;
  const toolOptions = toolOptionsOf(variant);
  return {
    name,
    selection,
    assets: {
      ...assets,
      task,
      ...(systemPrompt === undefined ? {} : { systemPrompt }),
      ...(outputSchema === undefined ? {} : { outputSchema }),
    },
    settings: {
      ...(variant.provider === undefined ? {} : { provider: variant.provider }),
      ...(variant.model === undefined ? {} : { model: variant.model }),
      ...(variant.thinking === undefined ? {} : { thinking: variant.thinking }),
      ...(limits?.maxFailedAttempts === undefined ? {} : { maxFailedAttempts: limits.maxFailedAttempts }),
      ...(limits?.maxIterations === undefined ? {} : { maxIterations: limits.maxIterations }),
      ...(limits?.maxProviderRetries === undefined ? {} : { maxProviderRetries: limits.maxProviderRetries }),
      ...(limits?.maxCorrectionRounds === undefined ? {} : { maxCorrectionRounds: limits.maxCorrectionRounds }),
    },
    ...(toolOptions === undefined ? {} : { toolOptions }),
  };
}
