import { isInfrastructureError, type Scorer, type Span } from '@evalmany/core';
import { optionNames, rejectUnknownKeys } from '@evalmany/core/internal';
import { canonicalJson, describeValue, errorMessage, isPlainObject } from '@evalmany/core/util';
import { checkName, expectedFrom, isArrayLength, pickOutput, recordedCalls } from './common.js';

const SPAN_ERROR = Symbol('tool span error');

/**
 * Ordered successes scan the lists once. Mismatches use a longest common subsequence
 * for credit. `any` searches for a maximum assignment and has a lower limit.
 */
const MAX_CALLS = 2_000;
const MAX_ANY_CALLS = 256;

/** The most calls in a list, and what the message says about the order that sets it. */
interface CallLimit {
  max: number;
  note: string;
}

/** One call of a tool by an agent: its name, JSON arguments and optional JSON result. */
export interface ToolCallSpec {
  name: string;
  /** Default: no arguments, the same as `{}`. */
  args?: object | undefined;
  /** Required when results are compared. Strings are not parsed. */
  result?: unknown;
}

/**
 * How the calls are compared. `exact`: the same calls in the same order, with no other call.
 * `inOrder`: the expected calls in that order; other calls may come between them. `any`: all the
 * expected calls, in any order; other calls may come too.
 */
export type ToolCallOrder = 'exact' | 'inOrder' | 'any';

/**
 * How the arguments of a call are compared. `equal`: the same arguments. `subset`: the output
 * has every argument of the expected call, with a matching value, and may have more; this holds
 * at every depth of an object. `ignore`: do not compare arguments.
 */
export type ToolCallMatch = 'equal' | 'subset' | 'ignore';

export interface ToolCallsOptions<O, E> {
  /** Name of the scorer. Default: `tool-calls`. */
  name?: string | undefined;
  /** How the lists of calls are compared (`ToolCallOrder`). Default: `exact`. */
  order?: ToolCallOrder | undefined;
  /** How arguments are compared (`ToolCallMatch`). Default: `equal`. */
  argsMatch?: ToolCallMatch | undefined;
  /** Compare JSON results like arguments, independently. Default: `ignore`. */
  resultsMatch?: ToolCallMatch | undefined;
  /** Picks calls from the output when no spans were recorded. Default: the output itself. */
  output?: ((output: O) => readonly ToolCallSpec[] | undefined) | undefined;
  /**
   * The expected calls: an array, or a function that picks it from the `expected` of the case.
   * Default: the `expected` of the case. With the order `inOrder` or `any` the array must not be
   * empty, because it would pass for any output. A case without `expected`, a function that returns
   * `undefined`, and calls that are not valid end the trial in `error`: they are mistakes in the
   * dataset, not wrong answers.
   */
  expected?:
    | readonly ToolCallSpec[]
    | ((expected: E) => readonly ToolCallSpec[] | undefined)
    | undefined;
}

const OPTIONS = optionNames<ToolCallsOptions<unknown, unknown>>({
  name: true,
  order: true,
  argsMatch: true,
  resultsMatch: true,
  output: true,
  expected: true,
});

/** A checked call: JSON values, or defaults for fields that are ignored or absent. */
export interface Call {
  name: string;
  args: Record<string, unknown>;
  result: unknown;
  /** A failed span, or the diagnostic supplied by a failed tool turn. */
  error: boolean | string;
}

interface CallModes {
  args: ToolCallMatch;
  results: ToolCallMatch;
}

type CallSource = 'expected' | 'output' | 'conversation';
type CallFields = Record<PropertyKey, unknown>;

/** The shared reader and comparator; the scorer chooses which calls to compare. */
export interface CallMatching {
  readonly limit: CallLimit;
  readonly compareResults: boolean;
  visit(label: string, value: unknown, see: (where: string, raw: CallFields) => void): void;
  parse(where: string, raw: CallFields, source: CallSource): Call;
  read(source: 'expected' | 'output', value: unknown): Call[];
  compare(wanted: Call[], actual: Call[]): { value: number; pass: boolean; reason: string };
}

interface Matcher {
  same: (want: Call, got: Call) => boolean;
  show: (call: Call) => string;
  missingResult: (want: Call, actual: Call[], from?: number) => string;
}

/** How many expected calls the output has, and what the first difference is (none when all match). */
interface Comparison {
  hits: number;
  /** The number of calls that a perfect match has: the value is `hits / total`. */
  total: number;
  mismatch: string | undefined;
}

type Compare = (wanted: Call[], actual: Call[], matcher: Matcher) => Comparison;

// Package-internal comparisons; not re-exported from the scorer package entry point.
export const COMPARE: Record<ToolCallOrder, Compare> = {
  exact(wanted, actual, matcher) {
    const mismatch = firstPositionMismatch(wanted, actual, matcher);
    return {
      hits: mismatch === undefined ? wanted.length : longestCommon(wanted, actual, matcher),
      total: Math.max(wanted.length, actual.length),
      mismatch,
    };
  },
  inOrder(wanted, actual, matcher) {
    const mismatch = firstMissingInOrder(wanted, actual, matcher);
    return {
      hits: mismatch === undefined ? wanted.length : longestCommon(wanted, actual, matcher),
      total: wanted.length,
      mismatch,
    };
  },
  any(wanted, actual, matcher) {
    const owners = assignCalls(wanted, actual, matcher);
    const found = new Set(owners.filter((owner) => owner >= 0));
    const first = wanted.findIndex((_, index) => !found.has(index));
    return {
      hits: found.size,
      total: wanted.length,
      mismatch:
        first < 0
          ? undefined
          : `expected call ${first + 1}, ${matcher.show(wanted[first] as Call)}, not found${matcher.missingResult(wanted[first] as Call, actual)}`,
    };
  },
};

/**
 * Passes when the calls match in the chosen order. On an ordered mismatch, credit is the
 * longest common subsequence divided by the longer list (`exact`) or the expected list
 * (`inOrder`). `any` uses the maximum assignment divided by the expected list. The reason
 * names the first difference. Arguments must be JSON objects. Compared results must be JSON;
 * missing or failed recorded results never match. The limit is 2000 calls per list, or 256
 * for `any`.
 */
export function toolCalls<O = unknown, E = unknown>(
  options: ToolCallsOptions<O, E> = {},
): Scorer<unknown, O, E> {
  rejectUnknownKeys('toolCalls', options, OPTIONS);
  const {
    name = 'tool-calls',
    order = 'exact',
    argsMatch: args = 'equal',
    resultsMatch: results = 'ignore',
    output,
    expected,
  } = options;
  checkName('toolCalls', name);
  const matching = toolCallMatching(name, order, args, results);
  const wanted = expectedFrom(name, expected, (value) => {
    const calls = matching.read('expected', value);
    if (calls.length === 0 && order !== 'exact') {
      throw new TypeError(`${name}: expected needs at least one call for the order "${order}"`);
    }
    return calls;
  });
  return {
    name,
    version: '1',
    score({ evalCase, output: raw, spans }) {
      const want = wanted(evalCase);
      const calls = spans?.length ? projectedCalls(name, spans) : undefined;
      let actual: unknown;
      if (calls?.length) {
        actual = calls;
      } else {
        actual = pickOutput(raw, output);
        if (calls !== undefined && !Array.isArray(actual)) actual = calls;
      }
      return matching.compare(want, matching.read('output', actual));
    },
  };
}

export function toolCallMatching(
  name: string,
  order: ToolCallOrder,
  args: ToolCallMatch,
  results: ToolCallMatch,
): CallMatching {
  if (!Object.hasOwn(COMPARE, order)) {
    throw new TypeError(
      `${name}: order must be "exact", "inOrder" or "any", got ${describeValue(order)}`,
    );
  }
  if (args !== 'equal' && args !== 'subset' && args !== 'ignore') {
    throw new TypeError(
      `${name}: argsMatch must be "equal", "subset" or "ignore", got ${describeValue(args)}`,
    );
  }
  if (results !== 'equal' && results !== 'subset' && results !== 'ignore') {
    throw new TypeError(
      `${name}: resultsMatch must be "equal", "subset" or "ignore", got ${describeValue(results)}`,
    );
  }
  const modes = { args, results };
  const limit: CallLimit =
    order === 'any'
      ? { max: MAX_ANY_CALLS, note: ' for the order "any"' }
      : { max: MAX_CALLS, note: '' };
  const matcher = matcherFor(modes);
  const visit: CallMatching['visit'] = (label, value, see) => visitCalls(label, value, limit, see);
  const parse: CallMatching['parse'] = (where, raw, source) => toCall(where, raw, modes, source);
  return {
    limit,
    compareResults: results !== 'ignore',
    visit,
    parse,
    read(source, value) {
      const calls: Call[] = [];
      visit(`${name}: ${source}`, value, (where, raw) => calls.push(parse(where, raw, source)));
      return calls;
    },
    compare(want, actual) {
      const { hits, total, mismatch } = COMPARE[order](want, actual, matcher);
      const tally = `matched ${hits} of ${total} calls`;
      return {
        value: total === 0 ? 1 : hits / total,
        pass: mismatch === undefined,
        reason: mismatch === undefined ? tally : `${mismatch}; ${tally}`,
      };
    },
  };
}

function matcherFor(modes: CallModes): Matcher {
  const { args, results } = modes;
  const sameArgs = (want: Call, got: Call) =>
    want.name === got.name &&
    (args === 'ignore' || jsonMatches(want.args, got.args, args === 'subset'));
  const show = (call: Call) => showCall(call, modes);
  return {
    same: (want, got) =>
      sameArgs(want, got) &&
      (results === 'ignore' ||
        (!got.error &&
          got.result !== undefined &&
          jsonMatches(want.result, got.result, results === 'subset'))),
    show,
    missingResult(want, actual, from = 0) {
      if (results === 'ignore') return '';
      for (let at = from; at < actual.length; at++) {
        const got = actual[at] as Call;
        if (sameArgs(want, got) && (got.error || got.result === undefined))
          return `; got ${show(got)}`;
      }
      return '';
    },
  };
}

function showCall(call: Call, { args, results }: CallModes): string {
  const text = args === 'ignore' ? call.name : `${call.name}(${describeValue(call.args)})`;
  if (results === 'ignore') return text;
  const result = call.result === undefined ? 'no recorded result' : describeValue(call.result);
  const { error } = call;
  const status = error === true ? 'span status is error' : error;
  return `${text} -> ${result}${status ? ` (${status})` : ''}`;
}

/**
 * The recorded calls, in the form of output calls. A span without a name is invalid evidence and
 * throws misuse. Absent fields stay absent: missing args default to {}, and a missing result
 * cannot match null.
 */
function projectedCalls(name: string, spans: readonly Span[]): unknown[] {
  return recordedCalls(name, spans).map((call) => ({
    name: call.name,
    args: call.hasArguments ? call.arguments : undefined,
    ...(call.hasResult && { result: call.result }),
    [SPAN_ERROR]: call.error === true,
  }));
}

function visitCalls(
  label: string,
  value: unknown,
  limit: CallLimit,
  see: (where: string, raw: CallFields) => void,
): void {
  if (!Array.isArray(value)) {
    throw new TypeError(`${label} must be an array of tool calls, got ${describeValue(value)}`);
  }
  const count: unknown = value.length;
  if (!isArrayLength(count)) {
    const received = typeof count === 'number' ? describeValue(count) : typeof count;
    throw new TypeError(
      `${label} array length must be an unsigned 32-bit integer, got ${received}; use a call array`,
    );
  }
  if (count > limit.max) {
    throw new RangeError(
      `${label} must have at most ${limit.max} calls${limit.note}, got ${count}`,
    );
  }
  for (let index = 0; index < count; index++) {
    const where = `${label} call ${index + 1}`;
    if (!Object.hasOwn(value, index)) {
      throw new TypeError(`${where} is missing; supply an object with a name`);
    }
    const raw: unknown = value[index];
    if (typeof raw !== 'object' || raw === null) {
      throw new TypeError(`${where} must be an object with a name, got ${describeValue(raw)}`);
    }
    see(where, raw as CallFields);
  }
}

function toCall(where: string, call: CallFields, modes: CallModes, source: CallSource): Call {
  const { name, [SPAN_ERROR]: error } = call;
  if (typeof name !== 'string' || name === '') {
    throw new TypeError(`${where} must have a name that is not empty, got ${describeValue(name)}`);
  }
  const conversation = source === 'conversation';
  const place = `${where} (${name})`;
  const argsKey = conversation ? 'arguments' : 'args';
  return {
    name,
    args: modes.args === 'ignore' ? {} : toArgs(place, argsKey in call ? call[argsKey] : undefined),
    result:
      modes.results === 'ignore' || conversation
        ? undefined
        : toResult(place, call, source === 'expected'),
    error: error === true,
  };
}

/** Plain JSON, so that two calls compare by value and a `toJSON` method has run. */
function toArgs(where: string, args: unknown): Record<string, unknown> {
  if (args === undefined) return {};
  if (!isPlainObject(args)) {
    throw new TypeError(`${where}: args must be an object, got ${describeValue(args)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(canonicalJson(args));
  } catch (error) {
    if (isInfrastructureError(error)) throw error;
    throw new TypeError(`${where}: args are not JSON: ${errorMessage(error)}`, { cause: error });
  }
  if (!isPlainObject(parsed)) {
    throw new TypeError(`${where}: args must produce a JSON object, got ${describeValue(parsed)}`);
  }
  return parsed;
}

function toResult(where: string, call: object, required: boolean): unknown {
  if (!('result' in call)) {
    if (required) throw new TypeError(`${where}: result is required when results are compared`);
    return undefined;
  }
  const result = call.result;
  try {
    return JSON.parse(canonicalJson(result)) as unknown;
  } catch (error) {
    if (isInfrastructureError(error)) throw error;
    throw new TypeError(`${where}: result is not JSON: ${errorMessage(error)}`, { cause: error });
  }
}

/** Plain JSON values are equal, or the first holds in the second when `subset` is true. */
function jsonMatches(want: unknown, got: unknown, subset: boolean): boolean {
  const pending = [[want, got]];
  while (pending.length > 0) {
    const pair = pending.pop();
    if (pair !== undefined && !enqueueMatch(pair[0], pair[1], subset, pending)) return false;
  }
  return true;
}

function enqueueMatch(want: unknown, got: unknown, subset: boolean, pending: unknown[][]): boolean {
  if (isPlainObject(want) && isPlainObject(got)) {
    return enqueueObjectMatch(want, got, subset, pending);
  }
  if (Array.isArray(want) && Array.isArray(got)) {
    if (want.length !== got.length) return false;
    for (let index = 0; index < want.length; index++) pending.push([want[index], got[index]]);
    return true;
  }
  return want === got;
}

function enqueueObjectMatch(
  want: Record<string, unknown>,
  got: Record<string, unknown>,
  subset: boolean,
  pending: unknown[][],
): boolean {
  const keys = Object.keys(want);
  if (!subset && keys.length !== Object.keys(got).length) return false;
  for (const key of keys) {
    if (!Object.hasOwn(got, key)) return false;
    pending.push([want[key], got[key]]);
  }
  return true;
}

/** The length of the longest list of calls that both lists have in the same order. */
function longestCommon(wanted: Call[], actual: Call[], { same }: Matcher): number {
  let previous = new Uint16Array(actual.length + 1);
  let row = new Uint16Array(actual.length + 1);
  for (const want of wanted) {
    for (const [index, got] of actual.entries()) {
      row[index + 1] = same(want, got)
        ? (previous[index] as number) + 1
        : Math.max(previous[index + 1] as number, row[index] as number);
    }
    const next = previous;
    previous = row;
    row = next;
  }
  return previous[actual.length] ?? 0;
}

/**
 * The largest set of pairs of an expected call and a call of the output that match, with each call
 * in one pair. It returns, for each call of the output, the index of its expected call or -1. A
 * greedy pass is not enough: with `subset`, one call may match several expected calls.
 */
function assignCalls(wanted: Call[], actual: Call[], { same }: Matcher): number[] {
  const owners = new Array<number>(actual.length).fill(-1);
  const matched = new Array<number>(wanted.length).fill(-1);
  for (let start = 0; start < wanted.length; start++) {
    const { parents, free: unmatched } = findFreeCall(start, wanted, actual, same, owners);
    let free = unmatched;
    // Follow the augmenting path backwards. No call or user value uses the language stack.
    while (free >= 0) {
      const index = parents[free] as number;
      const previous = matched[index] as number;
      owners[free] = index;
      matched[index] = free;
      free = previous;
    }
  }
  return owners;
}

function findFreeCall(
  start: number,
  wanted: Call[],
  actual: Call[],
  same: Matcher['same'],
  owners: number[],
): { parents: number[]; free: number } {
  const parents = new Array<number>(actual.length).fill(-1);
  const queue = [start];
  // Array iteration also visits owners appended while searching this augmenting path.
  for (const index of queue) {
    for (let at = 0; at < actual.length; at++) {
      if ((parents[at] as number) >= 0 || !same(wanted[index] as Call, actual[at] as Call))
        continue;
      parents[at] = index;
      const owner = owners[at] as number;
      if (owner < 0) return { parents, free: at };
      queue.push(owner);
    }
  }
  return { parents, free: -1 };
}

function firstPositionMismatch(
  wanted: Call[],
  actual: Call[],
  { same, show }: Matcher,
): string | undefined {
  for (let index = 0; index < Math.max(wanted.length, actual.length); index++) {
    const want = wanted[index];
    const got = actual[index];
    if (want && got && same(want, got)) continue;
    const place = `call ${index + 1}`;
    if (!got) return `${place}: expected ${show(want as Call)}, got no call`;
    if (!want) return `${place}: unexpected ${show(got)}`;
    return `${place}: expected ${show(want)}, got ${show(got)}`;
  }
  return undefined;
}

/** The first expected call that the output lacks after the call that matched the one before. */
function firstMissingInOrder(
  wanted: Call[],
  actual: Call[],
  { same, show, missingResult }: Matcher,
): string | undefined {
  let from = 0;
  for (const [index, want] of wanted.entries()) {
    let at = from;
    while (at < actual.length && !same(want, actual[at] as Call)) at++;
    if (at === actual.length) {
      const after = from > 0 ? ` after call ${from}` : '';
      return `expected call ${index + 1}, ${show(want)}, not found${after}${missingResult(want, actual, from)}`;
    }
    from = at + 1;
  }
  return undefined;
}
