import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { boundedMessage, LlmFailure } from './errors.js';
import { readUserConfigurationLayers, type RunStoreConfigResolutionOptions } from './run-store-config.js';

/** The function an adapter module exports for each kind of store. */
export type StoreAdapterFunction = 'createRunStore' | 'createChatSessionStore';

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function invalid(message: string, cause?: unknown): LlmFailure {
  return new LlmFailure('CONFIGURATION_INVALID', 'configuration', boundedMessage(message), cause);
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

/**
 * The module of the adapter `name`, from the member `storeAdapters` of user-level configuration only, a later file
 * winning for a name; undefined when no file names the adapter. The configuration of the working directory is not
 * read, so that no checkout can name code to run.
 */
function adapterModule(name: string, options: RunStoreConfigResolutionOptions): string | undefined {
  let found: { readonly entry: unknown; readonly path: string } | undefined;
  for (const layer of readUserConfigurationLayers(options)) {
    const adapters = layer.value.storeAdapters;
    if (adapters === undefined) continue;
    if (!isObject(adapters)) throw invalid(`storeAdapters must be an object (${layer.path}).`);
    if (Object.hasOwn(adapters, name)) found = { entry: adapters[name], path: layer.path };
  }
  if (found === undefined) return undefined;
  const module = isObject(found.entry) ? found.entry.module : undefined;
  if (typeof module !== 'string' || !isAbsolute(module)) {
    throw invalid(`The storeAdapters entry ${name} must hold the absolute path of an ES module in module (${found.path}).`);
  }
  return module;
}

/**
 * The store that the adapter named `settings.type` creates from `settings` with its function `create`, or undefined
 * when user-level configuration names no adapter of that name. Every failure of an adapter that is named is a
 * CONFIGURATION_INVALID failure, unless its function throws an `LlmFailure` of its own.
 */
export async function createAdapterStore(create: StoreAdapterFunction, settings: { readonly type: string }, options: RunStoreConfigResolutionOptions = {}): Promise<object | undefined> {
  const path = adapterModule(settings.type, options);
  if (path === undefined) return undefined;
  let exported: Record<string, unknown>;
  try {
    exported = await import(pathToFileURL(path).href) as Record<string, unknown>;
  } catch (error) {
    throw invalid(`The store adapter module ${path} could not be loaded: ${reasonOf(error)}`, error);
  }
  const factory = exported[create];
  if (typeof factory !== 'function') throw invalid(`The store adapter module ${path} exports no function ${create}.`);
  let store: unknown;
  try {
    store = await (factory as (given: typeof settings) => unknown)(settings);
  } catch (error) {
    if (error instanceof LlmFailure) throw error;
    throw invalid(`The function ${create} of the store adapter module ${path} failed: ${reasonOf(error)}`, error);
  }
  if (!isObject(store)) throw invalid(`The function ${create} of the store adapter module ${path} returned no store.`);
  return store;
}
