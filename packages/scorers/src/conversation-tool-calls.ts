import { isInfrastructureError, type Scorer, type ScoreValue } from '@evalmany/core';
import { isSkipSignal, optionNames, rejectUnknownKeys } from '@evalmany/core/internal';
import { describeValue, errorMessage, isPlainObject, misuseError } from '@evalmany/core/util';
import { assertUnit, checkName, expectedFrom, isArrayLength, pickOutput } from './common.js';
import {
  type Call,
  type CallMatching,
  type ToolCallMatch,
  type ToolCallOrder,
  type ToolCallSpec,
  toolCallMatching,
} from './tool-calls.js';

/** An expected call. Without `turn`, the call can match any unpinned assistant turn. */
export interface ConversationToolCallSpec extends ToolCallSpec {
  /** Zero-based index in the full conversation, including user and tool turns. */
  turn?: number | undefined;
}

interface ConversationEvidence {
  readonly turns: readonly {
    readonly role: 'user' | 'assistant' | 'tool';
    readonly toolCalls?: readonly { name: string; arguments?: unknown; id?: string }[] | undefined;
    readonly callId?: string | undefined;
    readonly status?: 'ok' | 'error' | undefined;
    readonly content?: string | undefined;
  }[];
}

export interface ConversationToolCallsOptions<O = unknown, E = unknown> {
  /** Default: `conversation-tool-calls`. */
  name?: string | undefined;
  /** Compare each check in `any`, `inOrder`, or `exact` order. Default: `any`. */
  order?: ToolCallOrder | undefined;
  /** Compare JSON argument objects. Default: `ignore`. */
  argsMatch?: ToolCallMatch | undefined;
  /** Compare linked tool result text. Default: `ignore`. */
  resultsMatch?: ToolCallMatch | undefined;
  /** Passing threshold from 0 to 1 (default: 0.5), with a `1e-12` rounding allowance. */
  threshold?: number | undefined;
  /** Select the conversation. Default: the task output. */
  output?: ((output: O) => ConversationEvidence | undefined) | undefined;
  /** A non-empty call list or a picker. Default: the case reference. */
  expected?:
    | readonly ConversationToolCallSpec[]
    | ((expected: E) => readonly ConversationToolCallSpec[] | undefined)
    | undefined;
}

const WHO = 'conversationToolCalls';
const OPTIONS = optionNames<ConversationToolCallsOptions>({
  name: true,
  order: true,
  argsMatch: true,
  resultsMatch: true,
  threshold: true,
  output: true,
  expected: true,
});

type Groups = Map<number | undefined, Call[]>;

interface Check {
  turn?: number;
  wanted: Call[];
  actual: Call[];
}

/** Score tool calls in each pinned assistant turn and in the pool of unpinned turns. */
export function conversationToolCalls<O = unknown, E = unknown>(
  options: ConversationToolCallsOptions<O, E> = {},
): Scorer<unknown, O, E> {
  rejectUnknownKeys(WHO, options, OPTIONS);
  const {
    name = 'conversation-tool-calls',
    order = 'any',
    argsMatch = 'ignore',
    resultsMatch = 'ignore',
    threshold = 0.5,
    output,
    expected,
  } = options;
  checkName(WHO, name);
  assertUnit(name, 'threshold', threshold);
  if (output !== undefined && typeof output !== 'function') {
    throw new TypeError(`${name}: output must be a function, got ${describeValue(output)}`);
  }
  const matching = toolCallMatching(name, order, argsMatch, resultsMatch);
  const wanted = expectedFrom(name, expected, (value) => expectedGroups(name, value, matching));
  const cutoff = threshold - 1e-12;
  return {
    name,
    version: '1',
    score({ evalCase, output: raw }) {
      const groups = wanted(evalCase);
      let checks: Check[];
      try {
        checks = conversationChecks(pickOutput(raw, output), groups, matching);
      } catch (error) {
        if (isSkipSignal(error) || isInfrastructureError(error)) throw error;
        throw misuseError(
          `${name}: invalid conversation for case ${evalCase.id}: ${errorMessage(error)}`,
          { cause: error },
        );
      }
      return scoreChecks(checks, matching, cutoff);
    },
  };
}

function expectedGroups(name: string, value: unknown, matching: CallMatching): Groups {
  const groups: Groups = new Map();
  matching.visit(`${name}: expected`, value, (where, raw) => {
    const call = matching.parse(where, raw, 'expected');
    const { turn } = raw;
    if (
      turn !== undefined &&
      !(typeof turn === 'number' && Number.isSafeInteger(turn) && turn >= 0)
    ) {
      throw new TypeError(
        `${where}: turn must be a non-negative safe integer, got ${describeValue(turn)}`,
      );
    }
    const group = groups.get(turn);
    if (group === undefined) groups.set(turn, [call]);
    else group.push(call);
  });
  if (groups.size === 0) throw new TypeError(`${name}: expected needs at least one call`);
  return groups;
}

function turnsOf(value: unknown, pins: Iterable<number | undefined>): readonly unknown[] {
  const turns = isPlainObject(value) ? value['turns'] : undefined;
  if (!(Array.isArray(turns) && isArrayLength(turns.length) && turns.length > 0)) {
    throw new TypeError('turns must be a nonempty array; return a conversation');
  }
  for (const pin of pins) {
    if (pin !== undefined && pin >= turns.length) {
      throw new TypeError(
        `turn ${pin} is out of range for ${turns.length} turns; use a zero-based assistant index`,
      );
    }
  }
  return turns;
}

function turnObject(value: unknown, index: number): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new TypeError(`turn ${index} must be an object, got ${describeValue(value)}`);
  }
  return value;
}

function checkedRole(
  turn: Record<string, unknown>,
  index: number,
  pin: Call[] | undefined,
  hasUser: boolean,
) {
  const { role } = turn;
  if (role !== 'assistant' && role !== 'user' && role !== 'tool') {
    throw new TypeError(
      `turn ${index} role must be user, assistant or tool, got ${describeValue(role)}`,
    );
  }
  if (pin !== undefined && role !== 'assistant') {
    throw new TypeError(`turn ${index} must be an assistant turn to pin a call`);
  }
  if (role === 'assistant' && !hasUser) {
    throw new TypeError(`assistant turn ${index} needs a preceding user turn`);
  }
  if (role !== 'assistant' && Object.hasOwn(turn, 'toolCalls')) {
    throw new TypeError(`turn ${index} toolCalls belong to assistant turns`);
  }
  return role;
}

function conversationChecks(value: unknown, wanted: Groups, matching: CallMatching): Check[] {
  const turns = turnsOf(value, wanted.keys());
  const byId = matching.compareResults ? new Map<string, Call>() : undefined;
  const checkUnpinned = wanted.get(undefined);
  const pool: Check | undefined = checkUnpinned && { wanted: checkUnpinned, actual: [] };
  const checks: Check[] = [];
  const { max, note } = matching.limit;
  let hasUser = false;
  let assistant = false;
  let count = 0;
  for (const [index, entry] of turns.entries()) {
    const turn = turnObject(entry, index);
    const pin = wanted.get(index);
    switch (checkedRole(turn, index, pin, hasUser)) {
      case 'user':
        hasUser = true;
        continue;
      case 'tool':
        if (byId !== undefined) recordResult(index, turn, byId);
        continue;
      case 'assistant':
        break;
    }
    assistant = true;
    let actual = pool?.actual;
    if (pin !== undefined) {
      actual = [];
      checks.push({ turn: index, wanted: pin, actual });
    }
    const { toolCalls: rawCalls } = turn;
    if (rawCalls === undefined) continue;
    matching.visit(`output turn ${index}`, rawCalls, (where, raw) => {
      count++;
      if (count > max) {
        throw new RangeError(
          `conversation must have at most ${max} calls${note}, got at least ${count}`,
        );
      }
      const call = matching.parse(where, raw, 'conversation');
      if (byId !== undefined) indexCall(where, raw['id'], call, byId);
      actual?.push(call);
    });
  }
  if (!assistant) throw new TypeError('turns must include at least one assistant turn');
  if (pool !== undefined) checks.push(pool);
  return checks;
}

function indexCall(where: string, id: unknown, call: Call, byId: Map<string, Call>): void {
  if (typeof id !== 'string' || id.trim() === '' || byId.has(id)) {
    throw new TypeError(
      `${where}: id must be unique and nonblank when comparing results, got ${describeValue(id)}`,
    );
  }
  byId.set(id, call);
}

function recordResult(index: number, turn: Record<string, unknown>, byId: Map<string, Call>): void {
  const { callId, status, content } = turn;
  const call = typeof callId === 'string' ? byId.get(callId) : undefined;
  if (call === undefined) {
    throw new TypeError(
      `turn ${index} callId must name an earlier call, got ${describeValue(callId)}`,
    );
  }
  if (status !== 'ok' && status !== 'error') {
    throw new TypeError(`turn ${index} status must be ok or error, got ${describeValue(status)}`);
  }
  if (typeof content !== 'string' || !content.isWellFormed()) {
    throw new TypeError(
      `turn ${index} content must be a string without lone surrogates, got ${describeValue(content)}`,
    );
  }
  call.result = content;
  call.error = status === 'error' ? `tool turn ${index} result is an error` : false;
}

function scoreChecks(checks: Check[], matching: CallMatching, cutoff: number): ScoreValue {
  let total = 0;
  let matched = 0;
  let first: string | undefined;
  for (const { turn, wanted, actual } of checks) {
    const check = matching.compare(wanted, actual);
    total += check.value;
    if (check.pass) matched++;
    else first ??= `${turn === undefined ? 'unpinned calls' : `turn ${turn}`}: ${check.reason}`;
  }
  const value = total / checks.length;
  const tally = `${matched} of ${checks.length} tool checks matched`;
  return {
    value,
    pass: value >= cutoff,
    reason: first === undefined ? tally : `${tally}; ${first}`,
  };
}
