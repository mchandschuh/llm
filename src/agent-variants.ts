// The variants of a named agent (WI-0072): `agent.variants.json` beside `agent.md`, the selection of the variant of one
// run, and the digest of the values a run uses.
import { createHash, randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { AgentDefinitionTool, InlineAgentDefinition } from './agent-definition.js';
import { boundedMessage, LlmFailure } from './errors.js';
import { normalizeRequest } from './normalize.js';
import { DEFAULT_PROVIDER, defaultModelFor } from './provider-defaults.js';
import type { VariantSelectionKind } from './run-record.js';
import { REQUEST_SCHEMA, type InlineJsonSchema, type Thinking, type ToolDefinition } from './types.js';
import { canonicalJson } from './variant.js';
import { SEED_BOUND, selectVariant, type VariantPolicy } from './variant-selection.js';

/** @see schemas/agent-variants/v1/agent-variants.schema.json */
export const AGENT_VARIANTS_SCHEMA = 'https://schemas.handschuh.dev/llm/agent-variants/v1' as const;

/** The name of the file that declares the variants of the agent `<name>` in `<dir>/<name>/`. */
export const AGENT_VARIANTS_FILE = 'agent.variants.json';

/** The members of one variant, all optional: each one present replaces the value of the definition. */
export interface AgentVariant {
  readonly systemPromptFile?: string;
  readonly tools?: readonly AgentDefinitionTool[];
  readonly allowCommands?: readonly string[];
  readonly maxRounds?: number;
  readonly provider?: string;
  readonly model?: string;
  readonly thinking?: Thinking;
}

export interface AgentVariantsFile {
  readonly schema: typeof AGENT_VARIANTS_SCHEMA;
  readonly default: string;
  readonly variants: Readonly<Record<string, AgentVariant>>;
  readonly policy: VariantPolicy;
}

/** The variants an agent declares: the file and the directory of `agent.md`, which holds its prompt files. */
export interface DeclaredAgentVariants {
  readonly directory: string;
  readonly file: AgentVariantsFile;
}

/** The name of the variant of a run and how it was chosen, as its run records carry them. */
export interface AgentVariantChoice {
  readonly name: string;
  readonly selection: VariantSelectionKind;
}

/** A chosen variant: its choice and the values it replaces in the definition, only those it has. */
export interface ChosenAgentVariant {
  readonly choice: AgentVariantChoice;
  readonly values: Partial<Omit<InlineAgentDefinition, 'outputSchema'>>;
}

const schemaPath = fileURLToPath(new URL('../schemas/agent-variants/v1/agent-variants.schema.json', import.meta.url));
const validator = (() => new Ajv2020({ allErrors: true, strict: false }))().compile(JSON.parse(await readFile(schemaPath, 'utf8')) as Record<string, unknown>);

function failure(message: string): LlmFailure {
  return new LlmFailure('CONFIGURATION_INVALID', 'configuration', boundedMessage(message));
}

function declared(file: AgentVariantsFile): string {
  return Object.keys(file.variants).join(', ');
}

function problems(): string {
  return (validator.errors ?? []).slice(0, 5).map((error) => {
    const extra = typeof error.params?.additionalProperty === 'string' ? ` (${error.params.additionalProperty})` : '';
    return `${error.instancePath === '' ? 'the file' : error.instancePath} ${error.message ?? 'is invalid'}${extra}`;
  }).join('; ');
}

/**
 * The variants file of the agent directory, or undefined when there is none. Throws an LlmFailure CONFIGURATION_INVALID
 * that names the file when it cannot be read, does not satisfy agent-variants/v1, or has a default or a policy that
 * cannot select a declared variant. No prompt file is read here.
 */
export async function readAgentVariants(directory: string): Promise<AgentVariantsFile | undefined> {
  const path = join(directory, AGENT_VARIANTS_FILE);
  const invalid = (problem: string): LlmFailure => failure(`The agent variants file ${path} is invalid: ${problem}`);
  let source: string;
  try {
    source = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw failure(`The agent variants file ${path} could not be read.`);
  }
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw invalid('it is not valid JSON.');
  }
  if (!validator(value)) throw invalid(`it does not satisfy ${AGENT_VARIANTS_SCHEMA}: ${problems()}.`);
  const file = value as unknown as AgentVariantsFile;
  if (!Object.hasOwn(file.variants, file.default)) throw invalid(`the default variant '${file.default}' is not declared. Declared variants: ${declared(file)}.`);
  if (file.policy.type === 'split') {
    const weights = Object.entries(file.policy.weights);
    const undeclared = weights.map(([name]) => name).filter((name) => !Object.hasOwn(file.variants, name));
    if (undeclared.length > 0) throw invalid(`the split policy gives a weight to ${undeclared.map((name) => `'${name}'`).join(', ')}, which it does not declare. Declared variants: ${declared(file)}.`);
    if (weights.every(([, weight]) => weight === 0)) throw invalid('the split policy has only weights of 0, so it cannot select a variant.');
  }
  // The schema takes every number without a fraction; the loop counts to a safe integer only.
  for (const [name, variant] of Object.entries(file.variants)) {
    if (variant.maxRounds !== undefined && !Number.isSafeInteger(variant.maxRounds)) throw invalid(`maxRounds of variant '${name}' must be a positive integer.`);
  }
  return file;
}

/** The text of a prompt file, read as the text after the front matter of `agent.md` is. */
async function promptText(path: string, name: string): Promise<string> {
  try {
    return (await readFile(path, 'utf8')).replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n').trim();
  } catch {
    throw failure(`The systemPromptFile ${path} of variant '${name}' could not be read.`);
  }
}

/**
 * Chooses the variant of one run: `requested`, which always wins, otherwise the one the policy of the file selects.
 * An agent that declares none resolves to nothing, and fails when a variant is requested of it. Throws an LlmFailure
 * CONFIGURATION_INVALID for a requested variant that is not declared and for a prompt file that cannot be read.
 */
export async function chooseAgentVariant(agent: DeclaredAgentVariants | undefined, requested: string | undefined): Promise<ChosenAgentVariant | undefined> {
  if (agent === undefined) {
    if (requested === undefined) return undefined;
    throw failure(`Variant '${requested}' is not declared; the agent declares no variants.`);
  }
  const { file, directory } = agent;
  const choice = selectVariant(file.policy, file.default, requested, randomInt(SEED_BOUND));
  if (!Object.hasOwn(file.variants, choice.name)) throw failure(`Variant '${choice.name}' is not declared. Declared variants: ${declared(file)}.`);
  const { systemPromptFile, ...members } = file.variants[choice.name]!;
  const prompt = systemPromptFile === undefined ? {} : { systemPrompt: await promptText(join(directory, systemPromptFile), choice.name) };
  return { choice, values: { ...members, ...prompt } };
}

/** The values a run uses, which its digest covers; a provider, model or thinking left out is that of a call without it. */
export interface AgentDigestInputs {
  readonly systemPrompt: string | null;
  /** The definitions of the tools offered. */
  readonly tools: readonly ToolDefinition[];
  readonly allowCommands: readonly string[];
  readonly maxRounds: number;
  readonly outputSchema: InlineJsonSchema | null;
  readonly provider?: string;
  readonly model?: string;
  readonly thinking?: Thinking;
}

/** The thinking of a call that names none, as `normalizeRequest` fills it in. */
async function defaultThinking(): Promise<Thinking> {
  return (await normalizeRequest({ schema: REQUEST_SCHEMA, task: 'digest', systemPrompt: null }, { literalPromptText: true })).thinking;
}

/** The lowercase hexadecimal SHA-256 of the canonical serialization of the values of a run, and of nothing else. */
export async function agentDigest(inputs: AgentDigestInputs): Promise<string> {
  const provider = inputs.provider ?? DEFAULT_PROVIDER;
  const canonical = canonicalJson({
    systemPrompt: inputs.systemPrompt,
    tools: inputs.tools,
    allowCommands: inputs.allowCommands,
    maxRounds: inputs.maxRounds,
    outputSchema: inputs.outputSchema,
    provider,
    model: inputs.model ?? defaultModelFor(provider),
    thinking: inputs.thinking ?? await defaultThinking(),
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}
