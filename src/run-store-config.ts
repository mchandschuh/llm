import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { LlmFailure } from './errors.js';
import type { RunStoreConfig } from './run-store.js';

const DEFAULT_ENVIRONMENT_ROOT = 'LLM_CONFIG';
const CONFIG_FILE = 'config.json';

interface RunStoreConfigFile {
  readonly runStore?: {
    readonly type?: unknown;
    readonly rootDirectory?: unknown;
    readonly retention?: unknown;
  };
  readonly dataPolicies?: unknown;
}

/** One layer of the layered configuration that is present: the file it was read from and its parsed object. */
export interface ConfigurationLayer {
  readonly path: string;
  readonly value: Readonly<Record<string, unknown>>;
}

export interface RunStoreConfigResolutionOptions {
  readonly workingDirectory?: string;
  readonly homeDirectory?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}

function readConfigLayer(directory: string): RunStoreConfigFile | undefined {
  const path = join(directory, CONFIG_FILE);
  if (!existsSync(path)) return undefined;
  let value: unknown;
  try {
    if (!statSync(path).isFile()) throw new Error('not a file');
    value = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', `The run store configuration file could not be read: ${path}.`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', `The run store configuration file must contain an object: ${path}.`);
  }
  return value as RunStoreConfigFile;
}

function configuredString(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value) {
    throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', `${name} must be a non-empty string.`);
  }
  return value;
}

function configurationRoots(workingDirectory: string, homeDirectory: string, environment: Readonly<Record<string, string | undefined>>): string[] {
  const roots = [resolve(workingDirectory, '.config'), resolve(homeDirectory, '.llm')];
  const environmentRoot = environment[DEFAULT_ENVIRONMENT_ROOT];
  if (environmentRoot !== undefined) {
    if (!isAbsolute(environmentRoot)) {
      throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', `${DEFAULT_ENVIRONMENT_ROOT} must be an absolute directory.`);
    }
    const resolvedRoot = resolve(environmentRoot);
    if (!existsSync(resolvedRoot) || !lstatSync(resolvedRoot).isDirectory() || lstatSync(resolvedRoot).isSymbolicLink()) {
      throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', `${DEFAULT_ENVIRONMENT_ROOT} must point to an existing real directory.`);
    }
    roots.push(resolvedRoot);
  }
  return roots;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The run store configuration: the member `runStore` of `config.json` in `<working directory>/.config`, then
 * `<home>/.llm`, then the directory `LLM_CONFIG` names. Every member of it is returned as a setting of the store, each
 * taken whole from the last layer that sets it. `type` and `rootDirectory` are then resolved, `LLM_RUN_STORE` and
 * `LLM_RUN_STORE_ROOT` winning. Without a setting: type `jsonl`, root `<home>/.llm/runs`.
 */
export function resolveRunStoreConfig(options: RunStoreConfigResolutionOptions = {}): RunStoreConfig & { readonly rootDirectory: string } {
  const workingDirectory = resolve(options.workingDirectory ?? process.cwd());
  const homeDirectory = resolve(options.homeDirectory ?? homedir());
  const environment = options.environment ?? process.env;
  const roots = configurationRoots(workingDirectory, homeDirectory, environment);
  let settings: Record<string, unknown> = {};
  let type = 'jsonl';
  let rootDirectory = resolve(homeDirectory, '.llm', 'runs');

  for (const root of roots) {
    const configured = readConfigLayer(root)?.runStore;
    if (!configured) continue;
    if (isObject(configured)) settings = { ...settings, ...configured };
    type = configuredString(configured.type, 'runStore.type') ?? type;
    const configuredRoot = configuredString(configured.rootDirectory, 'runStore.rootDirectory');
    if (configuredRoot !== undefined) rootDirectory = resolve(workingDirectory, configuredRoot);
  }

  type = configuredString(environment.LLM_RUN_STORE, 'LLM_RUN_STORE') ?? type;
  const environmentRoot = configuredString(environment.LLM_RUN_STORE_ROOT, 'LLM_RUN_STORE_ROOT');
  if (environmentRoot !== undefined) {
    if (!isAbsolute(environmentRoot)) {
      throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', 'LLM_RUN_STORE_ROOT must be an absolute directory.');
    }
    rootDirectory = resolve(environmentRoot);
  }
  return { ...settings, type, rootDirectory };
}

/** The configuration directories of a call, the working directory's first. */
function rootsOf(options: RunStoreConfigResolutionOptions): string[] {
  const workingDirectory = resolve(options.workingDirectory ?? process.cwd());
  const homeDirectory = resolve(options.homeDirectory ?? homedir());
  return configurationRoots(workingDirectory, homeDirectory, options.environment ?? process.env);
}

function layersAt(roots: readonly string[]): readonly ConfigurationLayer[] {
  const layers: ConfigurationLayer[] = [];
  for (const root of roots) {
    const value = readConfigLayer(root);
    if (value !== undefined) layers.push({ path: join(root, CONFIG_FILE), value: value as Readonly<Record<string, unknown>> });
  }
  return layers;
}

/**
 * The `config.json` objects of the layers that exist, lowest layer first: `<working directory>/.config`, `<home>/.llm`,
 * then the directory `LLM_CONFIG` names, the layers `resolveRunStoreConfig` reads. A file that cannot be read, is not an
 * object, or an invalid `LLM_CONFIG` is a CONFIGURATION_INVALID failure.
 */
export function readConfigurationLayers(options: RunStoreConfigResolutionOptions = {}): readonly ConfigurationLayer[] {
  return layersAt(rootsOf(options));
}

/**
 * The layers of `readConfigurationLayers` that belong to the user: `<home>/.llm` and the directory `LLM_CONFIG` names,
 * without the configuration of the working directory.
 */
export function readUserConfigurationLayers(options: RunStoreConfigResolutionOptions = {}): readonly ConfigurationLayer[] {
  return layersAt(rootsOf(options).slice(1));
}

/**
 * The configured default retention of `llm runs prune`: the member `runStore.retention` of the last layer that sets it
 * (the layers of `resolveRunStoreConfig`), as written; undefined when no layer sets it. Only a string can be a retention.
 */
export function resolveRunStoreRetention(options: RunStoreConfigResolutionOptions = {}): string | undefined {
  let retention: string | undefined;
  for (const layer of readConfigurationLayers(options)) {
    const configured = (layer.value as RunStoreConfigFile).runStore?.retention;
    if (configured === undefined) continue;
    if (typeof configured !== 'string') throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', `runStore.retention must be a duration such as 30d (${layer.path}).`);
    retention = configured;
  }
  return retention;
}
