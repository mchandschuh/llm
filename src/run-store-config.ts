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
  };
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

/**
 * The run store configuration: the member `runStore` (`type`, `rootDirectory`) of `config.json` in
 * `<working directory>/.config`, then `<home>/.llm`, then the directory `LLM_CONFIG` names, each later layer
 * winning, then `LLM_RUN_STORE` and `LLM_RUN_STORE_ROOT`. Without a setting: type `jsonl`, root `<home>/.llm/runs`.
 */
export function resolveRunStoreConfig(options: RunStoreConfigResolutionOptions = {}): RunStoreConfig & { readonly rootDirectory: string } {
  const workingDirectory = resolve(options.workingDirectory ?? process.cwd());
  const homeDirectory = resolve(options.homeDirectory ?? homedir());
  const environment = options.environment ?? process.env;
  const roots = configurationRoots(workingDirectory, homeDirectory, environment);
  let type = 'jsonl';
  let rootDirectory = resolve(homeDirectory, '.llm', 'runs');

  for (const root of roots) {
    const configured = readConfigLayer(root)?.runStore;
    if (!configured) continue;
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
  return { type, rootDirectory };
}
