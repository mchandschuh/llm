import { readFile, readdir, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { AGENT_VARIANTS_FILE, readAgentVariants, type AgentVariantsFile } from './agent-variants.js';
import { boundedMessage, LlmFailure } from './errors.js';
import { loadConfiguration, directoryConfigurationFailure, validatedDirectories, type DirectoryConfigurationSubject, type RequestsDirectoryResolutionOptions } from './requests-config.js';
import { parseSchema } from './schema.js';
import type { InlineJsonSchema, Thinking } from './types.js';

export const AGENT_DEFINITION_SCHEMA = 'https://schemas.handschuh.dev/llm/agent-definition/v1' as const;

/** The name of the file that defines the agent `<name>` in `<dir>/<name>/`. */
export const AGENT_DEFINITION_FILE = 'agent.md';

/** The name of the optional file beside `agent.md` that holds the output schema of the agent. */
export const AGENT_OUTPUT_SCHEMA_FILE = 'agent.outputSchema.json';

/** Guidance appended to every agent-directory configuration failure. */
export const AGENT_DIRECTORY_GUIDANCE = 'Configure ~/.llm/config.json:agentDirectories (an array of absolute directory paths) to point to llm agent definition directories.';

const AGENT_SUBJECT: DirectoryConfigurationSubject = { noun: 'agent', guidance: AGENT_DIRECTORY_GUIDANCE };

/** The tool names of a definition's `tools`, as `llm agent --tools` accepts them. */
export type AgentDefinitionTool = 'read' | 'write' | 'list' | 'edit' | 'run';

/** @see schemas/agent-definition/v1/agent-definition.schema.json */
export interface AgentDefinitionFrontMatter {
  readonly description: string;
  readonly tools: readonly AgentDefinitionTool[];
  readonly allowCommands: readonly string[];
  readonly maxRounds: number;
  readonly provider?: string;
  readonly model?: string;
  readonly thinking?: Thinking;
}

/** The members of a definition that a run uses, given to `runAgent` in place of the name of a definition. */
export interface InlineAgentDefinition {
  /** The system prompt of every provider call of the run. */
  readonly systemPrompt: string;
  readonly tools: readonly AgentDefinitionTool[];
  /** The executables that run_command may start; at least one when `tools` includes `run`. */
  readonly allowCommands: readonly string[];
  readonly maxRounds: number;
  readonly provider?: string;
  readonly model?: string;
  readonly thinking?: Thinking;
  /** The JSON Schema the final answer of a run must satisfy. */
  readonly outputSchema?: InlineJsonSchema;
}

/** A loaded definition: its front matter, its system prompt and where it was found. */
export interface AgentDefinition extends AgentDefinitionFrontMatter {
  readonly name: string;
  /** The configured directory the definition was found in. */
  readonly directory: string;
  /** The path of the definition file. */
  readonly path: string;
  /** The text after the front matter, without surrounding blank lines. */
  readonly systemPrompt: string;
  /** The schema of `agent.outputSchema.json`, when the agent has that file. */
  readonly outputSchema?: InlineJsonSchema;
  /** The document of `agent.variants.json`, when the agent has that file. */
  readonly variants?: AgentVariantsFile;
}

const schemaPath = fileURLToPath(new URL('../schemas/agent-definition/v1/agent-definition.schema.json', import.meta.url));
const validator = (() => new Ajv2020({ allErrors: true, strict: false }))().compile(JSON.parse(await readFile(schemaPath, 'utf8')) as Record<string, unknown>);

// ---------------------------------------------------------------------------------------------
// The YAML subset of the front matter: a mapping of plain keys to plain or quoted scalars, integers,
// and sequences of scalars in block (`- item`) and flow (`[a, b]`) form. Anything else is an error.
// ---------------------------------------------------------------------------------------------

class FrontMatterError extends Error {}

function fail(line: number, problem: string): never {
  throw new FrontMatterError(`front matter line ${line}: ${problem}`);
}

/** The value and the end index of the quoted scalar that starts at `start`; only a comment may follow it on the line. */
function readQuoted(text: string, start: number, line: number): { readonly value: string; readonly end: number } {
  const quote = text[start]!;
  let index = start + 1;
  let value = '';
  while (index < text.length) {
    const character = text[index]!;
    if (quote === "'") {
      if (character === "'") {
        if (text[index + 1] === "'") {
          value += "'";
          index += 2;
          continue;
        }
        return { value, end: index + 1 };
      }
      value += character;
      index += 1;
      continue;
    }
    if (character === '"') return { value, end: index + 1 };
    if (character === '\\') {
      const escaped = text[index + 1];
      if (escaped === undefined) break;
      if (escaped === 'u') {
        const hex = text.slice(index + 2, index + 6);
        if (!/^[0-9a-fA-F]{4}$/u.test(hex)) fail(line, 'a \\u escape needs four hexadecimal digits.');
        value += String.fromCharCode(Number.parseInt(hex, 16));
        index += 6;
        continue;
      }
      const simple: Readonly<Record<string, string>> = { '"': '"', '\\': '\\', '/': '/', n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', 0: '\u0000' };
      if (!(escaped in simple)) fail(line, `unsupported escape \\${escaped} in a double-quoted string.`);
      value += simple[escaped]!;
      index += 2;
      continue;
    }
    value += character;
    index += 1;
  }
  return fail(line, 'a quoted string is not closed.');
}

function endOfValue(text: string, end: number, line: number): void {
  const rest = text.slice(end);
  if (rest.trim() !== '' && !/^\s+#/u.test(rest)) fail(line, `unexpected text after the value: ${JSON.stringify(rest.trim())}.`);
}

/** The typed value of a plain scalar: null, a boolean, a number or a string. */
function plainValue(text: string, line: number): unknown {
  if (text === '') return null;
  if (/^[-?:](\s|$)/u.test(text) || /^[{}&*!|>%@`]/u.test(text)) fail(line, `unsupported YAML syntax: ${JSON.stringify(text)}; quote the value.`);
  if (/:(\s|$)/u.test(text)) fail(line, `a plain value cannot contain ": ": ${JSON.stringify(text)}; quote the value.`);
  if (/^(null|Null|NULL|~)$/u.test(text)) return null;
  if (/^(true|True|TRUE)$/u.test(text)) return true;
  if (/^(false|False|FALSE)$/u.test(text)) return false;
  if (/^[-+]?[0-9]+$/u.test(text)) return Number(text);
  if (/^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$/u.test(text)) return Number(text);
  return text;
}

/** A value after `key:` or `- `: a quoted or plain scalar, or a flow sequence. */
function parseValue(source: string, line: number): unknown {
  const text = source.trim();
  if (text.startsWith('"') || text.startsWith("'")) {
    const quoted = readQuoted(text, 0, line);
    endOfValue(text, quoted.end, line);
    return quoted.value;
  }
  if (text.startsWith('[')) return parseFlowSequence(text, line);
  const comment = /\s#/u.exec(text);
  return plainValue((comment === null ? text : text.slice(0, comment.index)).trim(), line);
}

function parseFlowSequence(text: string, line: number): unknown[] {
  const items: unknown[] = [];
  let index = 1;
  const skip = (): void => {
    while (index < text.length && /\s/u.test(text[index]!)) index += 1;
  };
  skip();
  if (text[index] === ']') {
    endOfValue(text, index + 1, line);
    return items;
  }
  for (;;) {
    skip();
    const character = text[index];
    if (character === undefined) return fail(line, 'a flow sequence is not closed with ].');
    if (character === '"' || character === "'") {
      const quoted = readQuoted(text, index, line);
      items.push(quoted.value);
      index = quoted.end;
    } else {
      const start = index;
      while (index < text.length && text[index] !== ',' && text[index] !== ']') {
        if (text[index] === '[' || text[index] === '{') fail(line, 'nested collections are not supported.');
        index += 1;
      }
      if (index >= text.length) return fail(line, 'a flow sequence is not closed with ].');
      const item = text.slice(start, index).trim();
      if (item === '') fail(line, 'a flow sequence has an empty item.');
      items.push(plainValue(item, line));
    }
    skip();
    if (text[index] === ',') {
      index += 1;
      skip();
      if (text[index] === ']') {
        endOfValue(text, index + 1, line);
        return items;
      }
      continue;
    }
    if (text[index] === ']') {
      endOfValue(text, index + 1, line);
      return items;
    }
    return fail(line, 'a flow sequence needs "," between its items.');
  }
}

/** Parses the lines of a front matter into a plain object; `firstLine` is the number of its first line in the file. */
function parseFrontMatter(lines: readonly string[], firstLine: number): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  let index = 0;
  const ignorable = (line: string): boolean => line.trim() === '' || line.trimStart().startsWith('#');
  while (index < lines.length) {
    const raw = lines[index]!;
    const number = firstLine + index;
    index += 1;
    if (ignorable(raw)) continue;
    if (/^\s/u.test(raw)) fail(number, 'unexpected indentation.');
    const entry = /^([A-Za-z_][A-Za-z0-9_-]*):(?:[ \t]+(.*))?$/u.exec(raw);
    if (entry === null) fail(number, `expected "<key>: <value>", found ${JSON.stringify(raw)}.`);
    const key = entry[1]!;
    if (Object.hasOwn(result, key)) fail(number, `the key ${key} is given twice.`);
    const rest = (entry[2] ?? '').trim();
    if (rest !== '' && !rest.startsWith('#')) {
      result[key] = parseValue(rest, number);
      continue;
    }
    // No value on the line: a block sequence follows, or the value is null.
    const items: unknown[] = [];
    while (index < lines.length) {
      const next = lines[index]!;
      if (ignorable(next)) {
        index += 1;
        continue;
      }
      const item = /^\s*-(?:[ \t]+(.*))?$/u.exec(next);
      if (item === null) break;
      items.push(parseValue(item[1] ?? '', firstLine + index));
      index += 1;
    }
    result[key] = items.length > 0 ? items : null;
  }
  return result;
}

/** Splits a definition into its front-matter lines and its system prompt, or throws a FrontMatterError. */
function splitDefinition(source: string): { readonly lines: readonly string[]; readonly prompt: string } {
  const lines = source.replace(/^﻿/u, '').replace(/\r\n?/gu, '\n').split('\n');
  if (lines[0]?.trimEnd() !== '---') throw new FrontMatterError('the file has no front matter: its first line must be --- and the front matter must end with a --- line.');
  const closing = lines.findIndex((line, index) => index > 0 && line.trimEnd() === '---');
  if (closing === -1) throw new FrontMatterError('the front matter is not closed: it must end with a --- line.');
  return { lines: lines.slice(1, closing), prompt: lines.slice(closing + 1).join('\n').trim() };
}

function schemaProblems(document = 'the front matter'): string {
  return (validator.errors ?? []).slice(0, 5).map((error) => {
    const extra = typeof error.params?.additionalProperty === 'string' ? ` (${error.params.additionalProperty})` : '';
    return `${error.instancePath === '' ? document : error.instancePath} ${error.message ?? 'is invalid'}${extra}`;
  }).join('; ');
}

/**
 * Throws an LlmFailure CONFIGURATION_INVALID unless the members a run uses satisfy what agent-definition/v1 requires of
 * them in a definition file, which the `description` a run does not use is filled in for.
 */
export function assertRunnableDefinition(definition: InlineAgentDefinition): void {
  const invalid = (problem: string): LlmFailure => new LlmFailure('CONFIGURATION_INVALID', 'configuration', boundedMessage(`The agent definition of the run is invalid: ${problem}`));
  const { systemPrompt, tools, allowCommands, maxRounds, provider, model, thinking } = definition;
  if (typeof systemPrompt !== 'string') throw invalid('systemPrompt must be a string.');
  const members = { description: 'run', tools, allowCommands, maxRounds, ...(provider === undefined ? {} : { provider }), ...(model === undefined ? {} : { model }), ...(thinking === undefined ? {} : { thinking }) };
  if (!validator(members)) throw invalid(`it does not satisfy ${AGENT_DEFINITION_SCHEMA}: ${schemaProblems('the definition')}.`);
  // The schema takes every number without a fraction; the loop counts to a safe integer only.
  if (!Number.isSafeInteger(maxRounds)) throw invalid('maxRounds must be a positive integer.');
  const { outputSchema } = definition;
  if (outputSchema === undefined) return;
  // parseSchema also takes JSON text, which the member of a definition is not.
  if (outputSchema === null || typeof outputSchema !== 'object' || Array.isArray(outputSchema)) throw invalid('outputSchema must be a JSON Schema object.');
  try {
    parseSchema(outputSchema);
  } catch {
    throw invalid('outputSchema is not a usable JSON Schema.');
  }
}

/** The output schema in the directory of an agent, or undefined when it has none; throws an LlmFailure CONFIGURATION_INVALID that names the file when it cannot be used. */
async function readOutputSchema(directory: string): Promise<InlineJsonSchema | undefined> {
  const path = join(directory, AGENT_OUTPUT_SCHEMA_FILE);
  const invalid = (problem: string): LlmFailure => new LlmFailure('CONFIGURATION_INVALID', 'configuration', boundedMessage(`The output schema ${path} ${problem}`));
  let source: string;
  try {
    source = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw invalid('could not be read.');
  }
  try {
    return parseSchema(source, path).schema;
  } catch {
    throw invalid('is not a usable JSON Schema.');
  }
}

/**
 * Throws an LlmFailure CONFIGURATION_INVALID that names the variants file and the variant unless every declared variant,
 * applied to the front matter of the definition, satisfies agent-definition/v1, which agent-variants/v1 cannot state for
 * the members a variant leaves out. `systemPromptFile` is no member of a definition, so it is left out and not read.
 */
function assertValidVariants(frontMatter: AgentDefinitionFrontMatter, file: AgentVariantsFile, path: string): void {
  for (const [name, variant] of Object.entries(file.variants)) {
    const { systemPromptFile, ...members } = variant;
    if (validator({ ...frontMatter, ...members })) continue;
    // The file and the variant come first: a long message is cut.
    throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', boundedMessage(`The agent variants file ${path} is invalid: variant '${name}' applied to the definition does not satisfy ${AGENT_DEFINITION_SCHEMA}: ${schemaProblems('the definition')}.`));
  }
}

/** The front matter of a definition file's text and its system prompt; throws an LlmFailure CONFIGURATION_INVALID that names `path` when the definition is invalid. */
export function parseAgentDefinition(source: string, path: string): { readonly frontMatter: AgentDefinitionFrontMatter; readonly systemPrompt: string } {
  const invalid = (problem: string): LlmFailure => new LlmFailure('CONFIGURATION_INVALID', 'configuration', `The agent definition ${path} is invalid: ${problem}`);
  let parsed: Record<string, unknown>;
  let prompt: string;
  try {
    const split = splitDefinition(source);
    parsed = parseFrontMatter(split.lines, 2);
    prompt = split.prompt;
  } catch (error) {
    if (error instanceof FrontMatterError) throw invalid(error.message);
    throw error;
  }
  if (!validator(parsed)) throw invalid(`the front matter does not satisfy ${AGENT_DEFINITION_SCHEMA}: ${schemaProblems()}.`);
  return { frontMatter: parsed as unknown as AgentDefinitionFrontMatter, systemPrompt: prompt };
}

// ---------------------------------------------------------------------------------------------
// Resolution of `agentDirectories`, and the lookup of a name in them.
// ---------------------------------------------------------------------------------------------

/**
 * Resolves `agentDirectories` from the layered `config.json`, as `resolveRequestDirectories` resolves
 * `requestDirectories`: a non-empty array of absolute existing directories without `..`, each real directory kept once.
 */
export async function resolveAgentDirectories(options: RequestsDirectoryResolutionOptions = {}): Promise<readonly string[]> {
  const configured = (await loadConfiguration(options, AGENT_SUBJECT)).agentDirectories;
  if (configured === undefined) throw directoryConfigurationFailure(AGENT_SUBJECT, 'agentDirectories must be configured.');
  if (!Array.isArray(configured) || configured.length === 0) {
    throw directoryConfigurationFailure(AGENT_SUBJECT, 'agentDirectories must be a non-empty array of absolute directory paths.');
  }
  return validatedDirectories(configured.map((value: unknown, index) => ({ label: `agentDirectories[${index}]`, value })), AGENT_SUBJECT);
}

function assertAgentName(name: string): void {
  if (typeof name !== 'string' || name.length === 0 || name === '.' || name === '..' || name.startsWith('.')) {
    throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', `Agent '${name}': the agent name must be a non-empty directory name that does not start with a dot.`);
  }
  if (isAbsolute(name) || name.includes('/') || name.includes('\\') || /[\u0000-\u001f\u007f]/u.test(name)) {
    throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', `Agent '${name}': the agent name must be one safe child directory name.`);
  }
}

async function isDefinitionFile(directory: string, name: string): Promise<boolean> {
  try {
    return (await stat(join(directory, name, AGENT_DEFINITION_FILE))).isFile();
  } catch {
    return false;
  }
}

/** The configured directories that hold the definition file of `name`, in configuration order. */
async function directoriesDefining(directories: readonly string[], name: string): Promise<string[]> {
  const matches: string[] = [];
  for (const directory of directories) if (await isDefinitionFile(directory, name)) matches.push(directory);
  return matches;
}

/** Loads the definition `<dir>/<name>/agent.md` from the one of `directories` that holds it; throws an LlmFailure CONFIGURATION_INVALID when there is none, several, or the definition is invalid. */
export async function loadAgentDefinition(directories: readonly string[], name: string): Promise<AgentDefinition> {
  assertAgentName(name);
  const matches = await directoriesDefining(directories, name);
  if (matches.length > 1) {
    throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', `Agent '${name}' is ambiguous: it is defined in more than one configured agent directory: ${matches.join(', ')}. Rename or remove all but one copy, or remove a directory from ~/.llm/config.json:agentDirectories.`);
  }
  if (matches.length === 0) {
    throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', `Agent '${name}' is not defined in any configured agent directory (<directory>/${name}/${AGENT_DEFINITION_FILE}): ${directories.join(', ')}.`);
  }
  const directory = matches[0]!;
  const path = join(directory, name, AGENT_DEFINITION_FILE);
  let source: string;
  try {
    source = await readFile(path, 'utf8');
  } catch {
    throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', `The agent definition ${path} could not be read.`);
  }
  const { frontMatter, systemPrompt } = parseAgentDefinition(source, path);
  const agentDirectory = join(directory, name);
  const outputSchema = await readOutputSchema(agentDirectory);
  const variants = await readAgentVariants(agentDirectory);
  if (variants !== undefined) assertValidVariants(frontMatter, variants, join(agentDirectory, AGENT_VARIANTS_FILE));
  return { ...frontMatter, name, directory, path, systemPrompt, ...(outputSchema === undefined ? {} : { outputSchema }), ...(variants === undefined ? {} : { variants }) };
}

export interface AgentListingEntry {
  readonly name: string;
  readonly description: string;
}

export interface UnavailableAgentEntry {
  readonly name: string;
  readonly reason: string;
}

/** An agent name defined in more than one configured agent directory. */
export interface DuplicateAgentEntry {
  readonly name: string;
  readonly directories: readonly string[];
}

export interface DiscoveredAgents {
  readonly available: readonly AgentListingEntry[];
  readonly unavailable: readonly UnavailableAgentEntry[];
  readonly duplicates: readonly DuplicateAgentEntry[];
}

function compareNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Lists the agents of the configured directories: every child directory that holds an `agent.md`. A name defined
 * in more than one directory is reported only as a duplicate, because `llm agent --agent <name>` rejects it; a
 * definition that is invalid is reported as unavailable.
 */
export async function discoverAgents(directories: readonly string[]): Promise<DiscoveredAgents> {
  const locations = new Map<string, string[]>();
  for (const directory of directories) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || !(entry.isDirectory() || entry.isSymbolicLink())) continue;
      if (await isDefinitionFile(directory, entry.name)) locations.set(entry.name, [...(locations.get(entry.name) ?? []), directory]);
    }
  }
  const available: AgentListingEntry[] = [];
  const unavailable: UnavailableAgentEntry[] = [];
  const duplicates: DuplicateAgentEntry[] = [];
  for (const name of [...locations.keys()].sort(compareNames)) {
    const found = locations.get(name)!;
    if (found.length > 1) {
      duplicates.push({ name, directories: found });
      continue;
    }
    try {
      available.push({ name, description: (await loadAgentDefinition(found, name)).description.replace(/\s+/gu, ' ').trim() });
    } catch (error) {
      unavailable.push({ name, reason: boundedMessage(error instanceof Error ? error.message : 'The agent definition could not be loaded.') });
    }
  }
  return { available, unavailable, duplicates };
}
