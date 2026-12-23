import { ClaudeProvider } from './claude-provider.js';
import { LlmFailure } from './errors.js';
import { OpenRouterProvider } from './provider.js';
import type { LlmProvider } from './types.js';

const FACTORIES: Readonly<Record<string, () => LlmProvider>> = Object.freeze({
  claude: () => new ClaudeProvider(),
  openrouter: () => new OpenRouterProvider(),
});

/** Provider names that resolve to a built-in adapter, in sorted order. */
export const REGISTERED_PROVIDERS: readonly string[] = Object.freeze(Object.keys(FACTORIES).sort());

/**
 * What llm can do about an attempt whose answer it did not get, for each registered provider: `lookup`, whether it
 * can look up a past call, and `repeatSafe`, whether making the call again is safe. llm states nothing about a
 * provider that a caller injects.
 */
export type ProviderRecovery = Readonly<Record<string, { readonly lookup: boolean; readonly repeatSafe: boolean; readonly reason: string }>>;

export const PROVIDER_RECOVERY: ProviderRecovery = Object.freeze({
  claude: Object.freeze({
    lookup: false,
    repeatSafe: false,
    reason: 'llm runs the claude CLI with --no-session-persistence, keeps no identifier of the call and has no code that looks one up. A repeat is a new request without an idempotency key, which the provider may perform and charge again.',
  }),
  openrouter: Object.freeze({
    lookup: false,
    repeatSafe: false,
    reason: 'llm keeps no provider-side identifier of the call and has no code that looks one up. A repeat is a new request without an idempotency key, which the provider may perform and charge again.',
  }),
});

/**
 * Create the built-in adapter for a provider name. Callers that inject their
 * own `LlmProvider` bypass this registry.
 */
export function createProvider(name: string): LlmProvider {
  if (!Object.hasOwn(FACTORIES, name)) {
    throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', `No provider adapter is registered for ${name}. Registered providers: ${REGISTERED_PROVIDERS.join(', ')}.`);
  }
  return FACTORIES[name]!();
}
