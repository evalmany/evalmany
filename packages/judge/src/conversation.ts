import { canonicalJson, errorMessage, isPlainObject, misuseError } from '@trialkit/core/util';

/** One recorded user message, assistant decision or tool result. */
export interface ConversationTurn {
  id: string;
  role: 'user' | 'assistant' | 'tool';
  content: string;
  retrievedContexts?: string[];
  toolCalls?: { id: string; name: string; arguments: unknown }[];
  availableTools?: { name: string; description: string; inputSchema: Record<string, unknown> }[];
  callId?: string;
  status?: 'ok' | 'error';
  spanIds?: string[];
}

/** An ordered complete conversation. */
export interface Conversation {
  turns: ConversationTurn[];
}

function invalid(message: string): never {
  throw misuseError(`conversation: ${message}`);
}

function arrayKeys(value: unknown[], keys: (string | symbol)[]): void {
  if (keys.length !== value.length + 1 || keys[value.length] !== 'length') {
    invalid('JSON arrays must not have holes or extra fields');
  }
  for (let index = 0; index < value.length; index++) {
    if (keys[index] !== String(index)) invalid('JSON arrays must not have holes or extra fields');
  }
}

function jsonMembers(value: object, pending: unknown[]): void {
  const keys = Reflect.ownKeys(value);
  if (Array.isArray(value)) {
    arrayKeys(value, keys);
  } else if (!isPlainObject(value)) {
    invalid('values must be JSON');
  }
  for (const key of keys) {
    if (Array.isArray(value) && key === 'length') continue;
    if (typeof key !== 'string') invalid('JSON object keys must be strings');
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!(descriptor?.enumerable && 'value' in descriptor)) invalid('values must be JSON data');
    pending.push(descriptor.value);
  }
}

function jsonValue(value: unknown): void {
  const pending: unknown[] = [value];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const next = pending.pop();
    if (
      next === null ||
      typeof next === 'string' ||
      typeof next === 'boolean' ||
      typeof next === 'number'
    )
      continue;
    if (typeof next !== 'object') invalid('values must be JSON');
    if (seen.has(next)) continue;
    seen.add(next);
    jsonMembers(next, pending);
  }
}

function object(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  if (!isPlainObject(value)) invalid(`${label} must be an object`);
  if (Object.keys(value).some((key) => !keys.includes(key))) invalid(`${label} has unknown fields`);
  return value;
}

function nonblank(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.trim() === '') invalid(`${label} must be nonblank`);
}

function strings(value: unknown, label: string, nonempty: boolean): void {
  if (!Array.isArray(value)) invalid(`${label} must be an array`);
  for (const entry of value) {
    if (typeof entry !== 'string' || (nonempty && entry.trim() === '')) {
      invalid(`${label} must contain ${nonempty ? 'nonblank ' : ''}strings`);
    }
  }
}

function calls(value: unknown, seen: Set<string>): void {
  if (!Array.isArray(value)) invalid('toolCalls must be an array');
  for (const entry of value) {
    const call = object(entry, ['id', 'name', 'arguments'], 'tool call');
    const { id, name } = call;
    nonblank(id, 'tool call id');
    nonblank(name, 'tool call name');
    if (!Object.hasOwn(call, 'arguments')) invalid('tool call arguments are required');
    if (seen.has(id)) invalid('tool call ids must be unique');
    seen.add(id);
  }
}

function tools(value: unknown): void {
  if (!Array.isArray(value)) invalid('availableTools must be an array');
  for (const entry of value) {
    const tool = object(entry, ['name', 'description', 'inputSchema'], 'available tool');
    const { name, description, inputSchema } = tool;
    nonblank(name, 'available tool name');
    if (typeof description !== 'string' || !isPlainObject(inputSchema)) {
      invalid('available tools need a description and inputSchema object');
    }
  }
}

const TURN_KEYS = [
  'id',
  'role',
  'content',
  'retrievedContexts',
  'toolCalls',
  'availableTools',
  'callId',
  'status',
  'spanIds',
];

function assistantTurn(
  turn: Record<string, unknown>,
  callIds: Set<string>,
  hasUser: boolean,
): void {
  if (!hasUser) invalid('assistant decisions need preceding user context');
  const { retrievedContexts, toolCalls, availableTools } = turn;
  if (Object.hasOwn(turn, 'retrievedContexts'))
    strings(retrievedContexts, 'retrievedContexts', false);
  if (Object.hasOwn(turn, 'toolCalls')) calls(toolCalls, callIds);
  if (Object.hasOwn(turn, 'availableTools')) tools(availableTools);
}

function toolTurn(turn: Record<string, unknown>, callIds: Set<string>): void {
  const { callId, status } = turn;
  nonblank(callId, 'tool callId');
  if (!callIds.has(callId)) invalid('tool callId must refer to an earlier call');
  if (status !== 'ok' && status !== 'error') invalid('tool status must be ok or error');
}

function turnRoleFields(turn: Record<string, unknown>, role: string): void {
  if (
    role !== 'assistant' &&
    ['retrievedContexts', 'toolCalls', 'availableTools'].some((key) => Object.hasOwn(turn, key))
  ) {
    invalid('retrieval, calls and menus belong to assistant turns');
  }
  if (role !== 'tool' && (Object.hasOwn(turn, 'callId') || Object.hasOwn(turn, 'status'))) {
    invalid('callId and status belong to tool turns');
  }
}

function validateTurn(
  value: unknown,
  ids: Set<string>,
  callIds: Set<string>,
  hasUser: boolean,
): string {
  const turn = object(value, TURN_KEYS, 'turn');
  const { id, role, content, spanIds } = turn;
  nonblank(id, 'turn id');
  if (ids.has(id)) invalid('turn ids must be unique');
  ids.add(id);
  if (role !== 'user' && role !== 'assistant' && role !== 'tool') invalid('invalid turn role');
  if (typeof content !== 'string') invalid('turn content must be a string');
  if (Object.hasOwn(turn, 'spanIds')) strings(spanIds, 'spanIds', true);
  turnRoleFields(turn, role);
  if (role === 'assistant') assistantTurn(turn, callIds, hasUser);
  if (role === 'tool') toolTurn(turn, callIds);
  return role;
}

/** Validate a complete conversation and render canonical numbered JSON. */
export function conversationText(conversation: Conversation): string {
  jsonValue(conversation);
  const value = object(conversation, ['turns'], 'conversation');
  const { turns } = value;
  if (!Array.isArray(turns) || turns.length === 0) invalid('turns must be a nonempty array');
  const ids = new Set<string>();
  const callIds = new Set<string>();
  let hasUser = false;
  let hasAssistant = false;
  for (const entry of turns) {
    const role = validateTurn(entry, ids, callIds, hasUser);
    if (role === 'user') hasUser = true;
    if (role === 'assistant') hasAssistant = true;
  }
  if (!hasAssistant) invalid('at least one assistant decision is required');
  try {
    return canonicalJson({ turns: turns.map((turn, index) => ({ ...turn, number: index + 1 })) });
  } catch (error) {
    throw misuseError(`conversation: invalid JSON: ${errorMessage(error)}`, { cause: error });
  }
}
