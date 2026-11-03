import { toolCalls as recordedToolCalls, type Scorer, type Span } from '@trialkit/core';
import { canonicalJson, describeValue, errorMessage, isPlainObject } from '@trialkit/core/util';
import { expectedFrom, pickOutput } from './common.js';

/** One call of a tool by an agent: the tool's name and its arguments, an object of JSON values. */
export interface ToolCall {
  name: string;
  /** Default: no arguments, the same as `{}`. */
  args?: object | undefined;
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
 * at every depth of an object. `ignore`: the name only.
 */
export type ToolCallArgs = 'equal' | 'subset' | 'ignore';

export interface ToolCallsOptions<O, E> {
  /** Name of the scorer. Default: `tool-calls`. */
  name?: string;
  /** Default: `exact`. */
  order?: ToolCallOrder;
  /** Default: `equal`. */
  args?: ToolCallArgs;
  /** Picks calls from the output when no spans were recorded. Default: the output itself. */
  output?: (output: O) => readonly ToolCall[] | undefined;
  /**
   * The expected calls: an array, or a function that picks it from the `expected` of the case.
   * Default: the `expected` of the case. With the order `inOrder` or `any` the array must not be
   * empty, because it would pass for any output. A case without `expected`, a function that returns
   * `undefined`, and calls that are not valid end the trial in `error`: they are mistakes in the
   * dataset, not wrong answers.
   */
  expected?: readonly ToolCall[] | ((expected: E) => readonly ToolCall[] | undefined);
}

/** A call after the check: the arguments are plain JSON, or `{}` when they are ignored. */
interface Call {
  name: string;
  args: Record<string, unknown>;
}

interface Matcher {
  same: (want: Call, got: Call) => boolean;
  show: (call: Call) => string;
}

/** How many expected calls the output has, and what the first difference is (none when all match). */
interface Comparison {
  hits: number;
  /** The number of calls that a perfect match has: the value is `hits / total`. */
  total: number;
  mismatch: string | undefined;
}

type Compare = (wanted: Call[], actual: Call[], matcher: Matcher) => Comparison;

const COMPARE: Record<ToolCallOrder, Compare> = {
  exact(wanted, actual, matcher) {
    return {
      hits: longestCommon(wanted, actual, matcher),
      total: Math.max(wanted.length, actual.length),
      mismatch: firstPositionMismatch(wanted, actual, matcher),
    };
  },
  inOrder(wanted, actual, matcher) {
    return {
      hits: longestCommon(wanted, actual, matcher),
      total: wanted.length,
      mismatch: firstMissingInOrder(wanted, actual, matcher),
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
          : `expected call ${first + 1}, ${matcher.show(wanted[first] as Call)}, not found`,
    };
  },
};

/**
 * Passes when the calls of the output match the expected calls. The output is the list of calls
 * that an agent made. The value is the share of calls that match: with `exact`, the longest run of
 * calls that both lists have in the same order, over the longer list, so that a skipped or an extra
 * call costs one call and not the rest; with `inOrder` and `any`, the expected calls that were
 * found, over the expected calls. The reason names the first difference. Arguments must be JSON
 * objects, and the scorer throws a TypeError for any other value.
 */
export function toolCalls<O = unknown, E = unknown>(
  options: ToolCallsOptions<O, E> = {},
): Scorer<unknown, O, E> {
  const { name = 'tool-calls', order = 'exact', args = 'equal', output, expected } = options;
  if (!Object.hasOwn(COMPARE, order)) {
    throw new TypeError(
      `${name}: order must be "exact", "inOrder" or "any", got ${describeValue(order)}`,
    );
  }
  if (args !== 'equal' && args !== 'subset' && args !== 'ignore') {
    throw new TypeError(
      `${name}: args must be "equal", "subset" or "ignore", got ${describeValue(args)}`,
    );
  }
  const matcher: Matcher = {
    same: (want, got) =>
      want.name === got.name &&
      (args === 'ignore' || jsonMatches(want.args, got.args, args === 'subset')),
    show: (call) => (args === 'ignore' ? call.name : `${call.name}(${describeValue(call.args)})`),
  };
  const wanted = expectedFrom(name, expected, (value) => {
    const calls = toCalls(name, 'expected', value, args);
    if (calls.length === 0 && order !== 'exact') {
      throw new TypeError(`${name}: expected needs at least one call for the order "${order}"`);
    }
    return calls;
  });
  return {
    name,
    version: '2',
    score({ evalCase, output: raw, spans }) {
      const calls = spans?.length ? projectedCalls(spans) : pickOutput(raw, output);
      const actual = toCalls(name, 'output', calls, args);
      const { hits, total, mismatch } = COMPARE[order](wanted(evalCase), actual, matcher);
      const tally = `matched ${hits} of ${total} calls`;
      return {
        value: total === 0 ? 1 : hits / total,
        pass: mismatch === undefined,
        reason: mismatch === undefined ? tally : `${mismatch}; ${tally}`,
      };
    },
  };
}

/** Keep absent arguments as undefined: the legacy contract defaults them to {}, not null. */
function projectedCalls(spans: readonly Span[]): { name: string | null; args: unknown }[] {
  return recordedToolCalls(spans).map((call) => ({
    name: call.name,
    args: Object.hasOwn(spans[call.index]?.attributes ?? {}, 'gen_ai.tool.call.arguments')
      ? call.arguments
      : undefined,
  }));
}

function toCalls(name: string, label: string, value: unknown, args: ToolCallArgs): Call[] {
  if (!Array.isArray(value)) {
    throw new TypeError(
      `${name}: ${label} must be an array of tool calls, got ${describeValue(value)}`,
    );
  }
  return value.map((call, index) => toCall(`${name}: ${label} call ${index + 1}`, call, args));
}

function toCall(where: string, call: unknown, args: ToolCallArgs): Call {
  if (typeof call !== 'object' || call === null) {
    throw new TypeError(`${where} must be an object with a name, got ${describeValue(call)}`);
  }
  const { name, args: raw } = call as { name?: unknown; args?: unknown };
  if (typeof name !== 'string' || name === '') {
    throw new TypeError(`${where} must have a name that is not empty, got ${describeValue(name)}`);
  }
  return { name, args: args === 'ignore' ? {} : toArgs(`${where} (${name})`, raw) };
}

/** Plain JSON, so that two calls compare by value and a `toJSON` method has run. */
function toArgs(where: string, args: unknown): Record<string, unknown> {
  if (args === undefined) return {};
  if (!isPlainObject(args)) {
    throw new TypeError(`${where}: args must be an object, got ${describeValue(args)}`);
  }
  try {
    return JSON.parse(canonicalJson(args)) as Record<string, unknown>;
  } catch (error) {
    throw new TypeError(`${where}: args are not JSON: ${errorMessage(error)}`);
  }
}

/** Plain JSON values are equal, or the first holds in the second when `subset` is true. */
function jsonMatches(want: unknown, got: unknown, subset: boolean): boolean {
  if (isPlainObject(want) && isPlainObject(got)) {
    const keys = Object.keys(want);
    return (
      (subset || keys.length === Object.keys(got).length) &&
      keys.every((key) => Object.hasOwn(got, key) && jsonMatches(want[key], got[key], subset))
    );
  }
  if (Array.isArray(want) && Array.isArray(got)) {
    return want.length === got.length && want.every((item, i) => jsonMatches(item, got[i], subset));
  }
  return want === got;
}

/** The length of the longest list of calls that both lists have in the same order. */
function longestCommon(wanted: Call[], actual: Call[], { same }: Matcher): number {
  let previous: number[] = new Array<number>(actual.length + 1).fill(0);
  for (const want of wanted) {
    const row = [0];
    for (const [index, got] of actual.entries()) {
      row.push(
        same(want, got)
          ? (previous[index] ?? 0) + 1
          : Math.max(previous[index + 1] ?? 0, row[index] ?? 0),
      );
    }
    previous = row;
  }
  return previous[actual.length] ?? 0;
}

/**
 * The largest set of pairs of an expected call and a call of the output that match, with each call
 * in one pair. It returns, for each call of the output, the index of its expected call or -1. A
 * greedy pass is not enough: with `subset`, one call may match several expected calls.
 */
function assignCalls(wanted: Call[], actual: Call[], { same }: Matcher): number[] {
  const owners: number[] = new Array<number>(actual.length).fill(-1);
  const claim = (index: number, seen: Set<number>): boolean => {
    const want = wanted[index] as Call;
    for (const [at, got] of actual.entries()) {
      if (seen.has(at) || !same(want, got)) continue;
      seen.add(at);
      const owner = owners[at] as number;
      if (owner < 0 || claim(owner, seen)) {
        owners[at] = index;
        return true;
      }
    }
    return false;
  };
  for (let index = 0; index < wanted.length; index++) claim(index, new Set());
  return owners;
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
  { same, show }: Matcher,
): string | undefined {
  let from = 0;
  for (const [index, want] of wanted.entries()) {
    const at = actual.findIndex((got, position) => position >= from && same(want, got));
    if (at < 0) {
      const after = from > 0 ? ` after call ${from}` : '';
      return `expected call ${index + 1}, ${show(want)}, not found${after}`;
    }
    from = at + 1;
  }
  return undefined;
}
