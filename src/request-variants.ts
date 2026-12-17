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
import { requestVariantsProblems } from './schema.js';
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
  };
}

interface VariantsFile {
  readonly schema: typeof REQUEST_VARIANTS_SCHEMA;
  readonly default: string;
  readonly variants: Readonly<Record<string, VariantDefinition>>;
}

/** The variant a request resolves to, applied to the assets and settings of its bundle. */
export interface ChosenVariant {
  readonly name: string;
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

/** Read and validate the variants file; absent when the bundle has none. */
async function readVariantsFile(loaded: LoadedRequestDirectory): Promise<VariantsFile | undefined> {
  const { requestName, requestDirectory } = loaded;
  const path = resolve(requestDirectory, `${requestName}.variants.json`);
  const source = await readAsset(requestName, path, VARIANTS_ASSET, false);
  if (source === undefined) return undefined;
  const value = parseObject(requestName, VARIANTS_ASSET, source);
  const problems = requestVariantsProblems(value);
  if (problems.length > 0) {
    throw configurationFailure(requestName, `the variants asset does not satisfy request-variants/v1: ${problems.join('; ')}.`);
  }
  const file = value as unknown as VariantsFile;
  if (!Object.hasOwn(file.variants, file.default)) {
    throw configurationFailure(requestName, `the variants asset names the default variant '${file.default}', which it does not declare. Declared variants: ${declared(file.variants)}.`);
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
 * Choose the variant of one loaded bundle: `requested`, otherwise the variants file's `default`. A bundle without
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
  const name = requested ?? file.default;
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
    },
    ...(toolOptions === undefined ? {} : { toolOptions }),
  };
}
