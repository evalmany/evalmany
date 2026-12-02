import { canonicalJson, describeValue, errorMessage, isPlainObject } from '@trialkit/core/util';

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

export const NO_CONVERSATION_SNAPSHOT = Symbol('no conversation snapshot');

/** The rule that a conversation breaks, and the owned value if the reader could copy it. */
export class ConversationProblem extends Error {
  snapshot: unknown = NO_CONVERSATION_SNAPSHOT;
}

function invalid(reason: string): never {
  throw new ConversationProblem(reason);
}

function readField(source: object, key: string): unknown {
  try {
    return Reflect.get(source, key);
  } catch {
    return invalid(`cannot read conversation field ${describeValue(key)}`);
  }
}

function arrayKeys(value: unknown[], keys: (string | symbol)[]): void {
  const length = readField(value, 'length');
  if (typeof length !== 'number') invalid('JSON arrays must not have holes or extra fields');
  if (keys.length !== length + 1 || keys[length] !== 'length') {
    invalid('JSON arrays must not have holes or extra fields');
  }
  for (let index = 0; index < length; index++) {
    if (keys[index] !== String(index)) invalid('JSON arrays must not have holes or extra fields');
  }
}

/** Read accepted fields from the caller's view, then check and render the owned copy. */
function jsonSnapshot(value: Record<string, unknown>): object {
  const copies = new Map<object, object>();
  function own(member: unknown): unknown {
    if (
      member === null ||
      typeof member === 'string' ||
      typeof member === 'boolean' ||
      typeof member === 'number'
    ) {
      return member;
    }
    if (typeof member !== 'object') invalid('values must be JSON');
    const prior = copies.get(member);
    if (prior !== undefined) return prior;
    const owned = Array.isArray(member) ? [] : {};
    copies.set(member, owned);
    return owned;
  }
  const root = own(value) as object;
  // The map visits newly added containers too; cycles are preserved for the canonical JSON check.
  for (const [source, owned] of copies) {
    const keys = Reflect.ownKeys(source);
    if (Array.isArray(source)) {
      arrayKeys(source, keys);
      keys.pop(); // length
    } else if (!isPlainObject(source)) {
      invalid('values must be JSON');
    }
    for (const key of keys) {
      if (typeof key !== 'string') invalid('JSON object keys must be strings');
      const descriptor = Object.getOwnPropertyDescriptor(source, key);
      if (!(descriptor?.enumerable && 'value' in descriptor)) invalid('values must be JSON data');
      descriptor.value = own(readField(source, key));
      descriptor.writable = true;
      descriptor.configurable = true;
      Object.defineProperty(owned, key, descriptor);
    }
  }
  return root;
}

function conversationSnapshot(value: unknown): unknown {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return value;
  try {
    if (isPlainObject(value)) return jsonSnapshot(value);
  } catch (error) {
    if (error instanceof ConversationProblem) throw error;
    invalid('cannot read conversation fields');
  }
  return invalid('conversation must be an object');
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

/** The turns of a valid conversation. Throws a `ConversationProblem` for the first rule that it breaks. */
function validConversation(conversation: unknown): ConversationTurn[] {
  const { turns } = object(conversation, ['turns'], 'conversation');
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
  return turns as ConversationTurn[];
}

/** A turn with the fields that a judge reads, and its 1-based position in the conversation. */
function selectedTurn(turn: ConversationTurn, index: number) {
  const { id, role, content, toolCalls, callId, status } = turn;
  return {
    id,
    role,
    content,
    ...(toolCalls !== undefined && { toolCalls }),
    ...(callId !== undefined && { callId }),
    ...(status !== undefined && { status }),
    number: index + 1,
  };
}

export function conversationValue(turns: readonly ConversationTurn[], end = turns.length) {
  const shown = [];
  for (let index = 0; index < end; index++) {
    shown.push(selectedTurn(turns[index] as ConversationTurn, index));
  }
  return { turns: shown };
}

/**
 * Canonical JSON of the turns of a conversation, or of a prefix of them: each turn has the fields
 * that a judge reads (`id`, `role`, `content` and, when it has them, `toolCalls`, `callId` and
 * `status`) and its 1-based `number`. A menu, a retrieval snapshot and span IDs are not shown.
 */
export function conversationText(turns: readonly ConversationTurn[]): string {
  try {
    return canonicalJson(conversationValue(turns));
  } catch (error) {
    // The reason of canonical JSON is its message without the name of the function.
    return invalid(errorMessage(error).replace(/^canonicalJson: /, ''));
  }
}

/** Check the complete conversation, including fields and turns that a metric will not show. */
export function checkedConversationTurns(value: unknown): readonly ConversationTurn[] {
  const snapshot = conversationSnapshot(value);
  try {
    const turns = validConversation(snapshot);
    canonicalJson(snapshot);
    return turns;
  } catch (error) {
    const problem =
      error instanceof ConversationProblem
        ? error
        : new ConversationProblem(errorMessage(error).replace(/^canonicalJson: /, ''));
    problem.snapshot = snapshot;
    throw problem;
  }
}

/** What `readConversation` finds: the turns and the text of all of them, or the rule that is broken. */
export type ReadConversation =
  | { readonly turns: readonly ConversationTurn[]; readonly text: string }
  | { readonly reason: string };

/**
 * Checks a value of any kind as a complete conversation: the wire format, unique IDs, calls and
 * results, and that canonical JSON can write it. It checks all of it, also what a judge does not
 * show. A conversation that breaks a rule gives the first rule, as a `reason`.
 */
export function readConversation(value: unknown): ReadConversation {
  try {
    const turns = checkedConversationTurns(value);
    return { turns, text: conversationText(turns) };
  } catch (error) {
    if (error instanceof ConversationProblem) return { reason: error.message };
    throw error;
  }
}
