import type { Span } from '@trialkit/core';
import { validateSpans } from '@trialkit/core/internal';
import {
  canonicalJson,
  describeValue,
  isPlainObject,
  misuseError,
  trimText,
} from '@trialkit/core/util';
import type { ConversationTurn } from './conversation.js';
import type { Tool } from './template.js';

/** A resource that a server offers. Its URI is the name of a resource call. */
export interface McpResource {
  readonly uri: string;
  readonly description: string;
}

/** One named argument of an offered prompt. */
export interface McpPromptArgument {
  readonly name: string;
  readonly description: string;
  readonly required: boolean;
}

/** A prompt that a server offers, not a captured prompt instruction. */
export interface McpPrompt {
  readonly name: string;
  readonly description: string;
  readonly arguments: readonly McpPromptArgument[];
}

/** The explicit capability snapshot of one server, applicable throughout the evidence. */
export interface McpServer {
  readonly name: string;
  readonly tools: readonly Tool[];
  readonly resources: readonly McpResource[];
  readonly prompts: readonly McpPrompt[];
}

/** One finished primitive invocation. Missing results are not successful invocations. */
export interface McpCall {
  readonly id: string;
  readonly server: string;
  readonly kind: 'tool' | 'resource' | 'prompt';
  readonly name: string;
  readonly arguments: object;
  readonly result: unknown;
  readonly error: boolean;
  readonly turnId?: string;
}

/** SDK-free MCP evidence, with wire keys shared by TypeScript and Python. */
export interface McpEvidence {
  readonly servers: readonly McpServer[];
  readonly calls: readonly McpCall[];
}

/** App-supplied values for a selected span. Present members replace derived values. */
export type McpSpanValues = Partial<Omit<McpCall, 'id' | 'kind' | 'arguments'>> & {
  /** A JSON object or JSON text of an object, for every primitive kind. */
  readonly arguments?: object | string;
};

class McpProblem extends Error {}

function invalid(reason: string): never {
  throw new McpProblem(reason);
}

function object(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  if (!isPlainObject(value)) invalid(`${label} must be an object`);
  if (Object.keys(value).some((key) => !keys.includes(key))) invalid(`${label} has unknown fields`);
  return value;
}

function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) invalid(`${label} must be an array`);
  return value;
}

function text(value: unknown, label: string, nonblank = false): asserts value is string {
  if (typeof value !== 'string' || (nonblank && trimText(value) === '')) {
    invalid(`${label} must be ${nonblank ? 'nonblank' : 'a string'}`);
  }
}

function unique(values: readonly string[], label: string): void {
  if (new Set(values).size !== values.length) invalid(`${label} must be unique`);
}

function named(value: unknown, keys: readonly string[], label: string, key = 'name') {
  const entry = object(value, keys, label);
  text(entry[key], `${label} ${key}`, true);
  text(entry['description'], `${label} description`);
  return entry;
}

function tool(value: unknown): string {
  const entry = named(value, ['name', 'description', 'inputSchema'], 'tool');
  if (!isPlainObject(entry['inputSchema'])) invalid('tool inputSchema must be an object');
  return entry['name'] as string;
}

function resource(value: unknown): string {
  return named(value, ['uri', 'description'], 'resource', 'uri')['uri'] as string;
}

function promptArgument(value: unknown): string {
  const entry = named(value, ['name', 'description', 'required'], 'prompt argument');
  if (typeof entry['required'] !== 'boolean') invalid('prompt argument required must be a boolean');
  return entry['name'] as string;
}

function prompt(value: unknown): string {
  const entry = named(value, ['name', 'description', 'arguments'], 'prompt');
  unique(
    array(entry['arguments'], 'prompt arguments').map(promptArgument),
    'prompt argument names',
  );
  return entry['name'] as string;
}

function server(value: unknown): string {
  const entry = object(value, ['name', 'tools', 'resources', 'prompts'], 'server');
  text(entry['name'], 'server name', true);
  unique(array(entry['tools'], 'tools').map(tool), 'tool names');
  unique(array(entry['resources'], 'resources').map(resource), 'resource uris');
  unique(array(entry['prompts'], 'prompts').map(prompt), 'prompt names');
  return entry['name'];
}

function call(value: unknown): string {
  const entry = object(
    value,
    ['id', 'server', 'kind', 'name', 'arguments', 'result', 'error', 'turnId'],
    'call',
  );
  text(entry['id'], 'call id', true);
  text(entry['server'], 'call server', true);
  if (entry['kind'] !== 'tool' && entry['kind'] !== 'resource' && entry['kind'] !== 'prompt') {
    invalid('call kind must be tool, resource or prompt');
  }
  text(entry['name'], 'call name', true);
  if (!isPlainObject(entry['arguments'])) invalid('call arguments must be an object');
  if (!Object.hasOwn(entry, 'result')) invalid('call result is required');
  if (typeof entry['error'] !== 'boolean') invalid('call error must be a boolean');
  if (Object.hasOwn(entry, 'turnId')) text(entry['turnId'], 'call turnId', true);
  return entry['id'];
}

interface JsonVisit {
  value: unknown;
  depth: number;
  leave: boolean;
}

/** Inspect data properties without reading accessors or accepting holes and extra array keys. */
function jsonMembers(value: object): unknown[] {
  const keys = Reflect.ownKeys(value);
  if (Array.isArray(value) && keys.length !== value.length + 1) {
    invalid('values must be plain JSON data');
  }
  const members: unknown[] = [];
  for (const key of keys) {
    if (Array.isArray(value) && key === 'length') continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !descriptor?.enumerable || !('value' in descriptor)) {
      invalid('values must be plain JSON data');
    }
    if (Array.isArray(value) && !/^(0|[1-9][0-9]*)$/.test(key)) {
      invalid('values must be plain JSON data');
    }
    members.push(descriptor.value);
  }
  return members;
}

function visitJson(item: JsonVisit, pending: JsonVisit[], active: Set<object>): void {
  const next = item.value;
  if (typeof next !== 'object' || next === null) {
    if (next !== null && !['string', 'boolean', 'number'].includes(typeof next)) {
      invalid('values must be plain JSON data');
    }
    return;
  }
  if (item.leave) {
    active.delete(next);
    return;
  }
  if (active.has(next)) invalid('values must be plain JSON data');
  if (item.depth > 64) invalid('mcp must have at most 64 container levels');
  if (!(Array.isArray(next) || isPlainObject(next))) invalid('values must be plain JSON data');
  active.add(next);
  pending.push({ ...item, leave: true });
  for (const member of jsonMembers(next)) {
    pending.push({ value: member, depth: item.depth + 1, leave: false });
  }
}

/** Check JSON data iteratively, before canonical encoding. No getter or toJSON is called. */
function jsonText(value: unknown): string {
  const pending: JsonVisit[] = [{ value, depth: 1, leave: false }];
  const active = new Set<object>();
  while (pending.length > 0) {
    const item = pending.pop();
    if (!item) break;
    visitJson(item, pending, active);
  }
  let encoded: string;
  try {
    encoded = canonicalJson(value);
  } catch {
    invalid('values must be JSON with finite numbers and no lone surrogate');
  }
  if (new TextEncoder().encode(encoded).length > 65_536) {
    invalid('mcp must be at most 65536 UTF-8 bytes');
  }
  return encoded;
}

function checked(value: unknown): { value: McpEvidence; text: string } {
  const encoded = jsonText(value);
  const entry = object(value, ['servers', 'calls'], 'mcp');
  unique(array(entry['servers'], 'servers').map(server), 'server names');
  unique(array(entry['calls'], 'calls').map(call), 'call ids');
  return { value: entry as unknown as McpEvidence, text: encoded };
}

/** Validate and select one field. Placement is checked before any target selection. */
export function readMcp(
  value: unknown,
  turns?: readonly ConversationTurn[],
  target?: string | null,
): { value: McpEvidence; text?: string } | { reason: string } {
  try {
    const read = checked(value);
    if (turns === undefined) return read;
    const positions = new Map(turns.map((turn, index) => [turn.id, { role: turn.role, index }]));
    for (const entry of read.value.calls) {
      if (entry.turnId === undefined || positions.get(entry.turnId)?.role !== 'assistant') {
        invalid('each call turnId must name an assistant turn of conversation');
      }
    }
    const position = (entry: McpCall) => positions.get(entry.turnId ?? '')?.index ?? -1;
    const end = target == null ? turns.length : (positions.get(target)?.index ?? -1);
    const calls = read.value.calls
      .filter((entry) => position(entry) <= end)
      .sort((a, b) => position(a) - position(b));
    return { value: { servers: read.value.servers, calls } };
  } catch (error) {
    if (error instanceof McpProblem) return { reason: error.message };
    throw error;
  }
}

function refuse(fn: string, reason: string, value: unknown): TypeError {
  return misuseError(`${fn}: ${reason}, got ${describeValue(value)}`);
}

/** Validate app-supplied evidence and return a detached JSON snapshot. No SDK is required. */
export function mcpEvidence(servers: readonly McpServer[], calls: readonly McpCall[]): McpEvidence {
  const value = { servers, calls };
  try {
    return JSON.parse(checked(value).text) as McpEvidence;
  } catch (error) {
    if (error instanceof McpProblem) throw refuse('mcpEvidence', error.message, value);
    throw error;
  }
}

const VALUE_KEYS = ['server', 'name', 'arguments', 'result', 'error', 'turnId'];

function kindOf(span: Span, values: Record<string, unknown>): McpCall['kind'] | undefined {
  const attributes = span.attributes;
  const method = attributes['mcp.method.name'];
  if (method === 'tools/call') return 'tool';
  if (method === 'resources/read') return 'resource';
  if (method === 'prompts/get') return 'prompt';
  if (method !== undefined) return undefined;
  return attributes['gen_ai.operation.name'] === 'execute_tool' &&
    (attributes['server.address'] !== undefined || Object.hasOwn(values, 'server'))
    ? 'tool'
    : undefined;
}

/** MCP tool errors can be in the result payload even when transport status is OK. */
function callError(span: Span, result: unknown): boolean {
  return span.status === 'error' || (isPlainObject(result) && result['isError'] === true);
}

function projectedCall(span: Span, kind: McpCall['kind'], values: Record<string, unknown>) {
  const attributes = span.attributes;
  const entry: Record<string, unknown> = { id: span.spanId, kind };
  if (Object.hasOwn(attributes, 'server.address')) entry['server'] = attributes['server.address'];
  if (kind === 'tool') {
    for (const [key, attribute] of [
      ['name', 'gen_ai.tool.name'],
      ['arguments', 'gen_ai.tool.call.arguments'],
      ['result', 'gen_ai.tool.call.result'],
    ] as const) {
      if (Object.hasOwn(attributes, attribute)) entry[key] = attributes[attribute];
    }
  } else if (kind === 'resource' && Object.hasOwn(attributes, 'mcp.resource.uri')) {
    entry['name'] = attributes['mcp.resource.uri'];
    entry['arguments'] = { uri: attributes['mcp.resource.uri'] };
  }
  Object.assign(entry, values);
  if (typeof entry['arguments'] === 'string') {
    try {
      entry['arguments'] = JSON.parse(entry['arguments']);
    } catch {
      invalid('call arguments must be JSON text of an object');
    }
  }
  if (!Object.hasOwn(values, 'error')) {
    entry['error'] = callError(span, entry['result']);
  }
  return entry;
}

/** Project selected MCP/GenAI spans. Missing capture data must be supplied in `values`. */
export function mcpEvidenceOf(
  spans: readonly Span[],
  servers: readonly McpServer[],
  values: Readonly<Record<string, McpSpanValues>> = {},
): McpEvidence {
  try {
    if (!isPlainObject(values)) invalid('values must be an object by span ID');
    jsonText(values);
    const used = new Set<string>();
    const calls: unknown[] = [];
    for (const span of validateSpans(spans, 'mcpEvidenceOf')) {
      const supplied = Object.hasOwn(values, span.spanId)
        ? object(values[span.spanId], VALUE_KEYS, 'span values')
        : {};
      const kind = kindOf(span, supplied);
      if (kind === undefined) continue;
      used.add(span.spanId);
      calls.push(projectedCall(span, kind, supplied));
    }
    if (Object.keys(values).some((id) => !used.has(id))) {
      invalid('values keys must name selected span IDs');
    }
    return JSON.parse(checked({ servers, calls }).text) as McpEvidence;
  } catch (error) {
    if (error instanceof McpProblem)
      throw refuse('mcpEvidenceOf', error.message, { servers, values });
    throw error;
  }
}
