import { type Scorer, type Span, type ToolCall, toolCallsOf } from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { canonicalJson, describeValue, misuseError } from '@trialkit/core/util';

export interface ToolPolicyOptions {
  /** Name of the scorer. Default: `tool-policy`. */
  name?: string | undefined;
  /** Tool names that may occur. Case-sensitive. `[]` permits none; default: no allowlist. */
  allowed?: readonly string[] | undefined;
  /** Tool names that must not occur. Case-sensitive. Default: `[]`. */
  forbidden?: readonly string[] | undefined;
  /** Maximum number of recorded tool calls, including errors. Default: no limit. */
  maxCalls?: number | undefined;
  /** Whether the same name and canonical JSON arguments may recur. Default: `true`. */
  allowRepeated?: boolean | undefined;
  /**
   * Loop limit: a block of one or more consecutive tool calls (same names and canonical JSON
   * arguments, status ignored) that occurs more than this many times in a row fails. An integer of
   * 1 or more. Default: no limit.
   */
  maxConsecutive?: number | undefined;
}

const OPTIONS = optionNames<ToolPolicyOptions>({
  name: true,
  allowed: true,
  forbidden: true,
  maxCalls: true,
  allowRepeated: true,
  maxConsecutive: true,
});

/** Enforces limits on recorded tool calls. At least one restriction must be active. */
export function toolPolicy(options: ToolPolicyOptions = {}): Scorer<unknown, unknown> {
  rejectUnknownKeys('toolPolicy', options, OPTIONS);
  const {
    name = 'tool-policy',
    allowed,
    forbidden = [],
    maxCalls,
    allowRepeated = true,
    maxConsecutive,
  } = options;
  if (typeof name !== 'string' || name === '') {
    throw new TypeError(`toolPolicy: name must be a non-empty string, got ${describeValue(name)}`);
  }
  const permitted = allowed === undefined ? undefined : names(name, 'allowed', allowed);
  const blocked = names(name, 'forbidden', forbidden);
  if (permitted !== undefined) {
    for (const tool of permitted) {
      if (blocked.has(tool)) {
        throw new TypeError(
          `${name}: tool ${describeValue(tool)} cannot be both allowed and forbidden`,
        );
      }
    }
  }
  checkInteger(name, 'maxCalls', maxCalls, 0);
  if (typeof allowRepeated !== 'boolean') {
    throw new TypeError(
      `${name}: allowRepeated must be a boolean, got ${describeValue(allowRepeated)}`,
    );
  }
  checkInteger(name, 'maxConsecutive', maxConsecutive, 1);
  if (
    permitted === undefined &&
    blocked.size === 0 &&
    maxCalls === undefined &&
    allowRepeated &&
    maxConsecutive === undefined
  ) {
    throw new TypeError(`${name}: set at least one restriction`);
  }
  return {
    name,
    version: '3',
    score({ spans }) {
      if (spans === undefined || spans.length === 0) {
        throw misuseError(`${name}: recorded spans are required`);
      }
      const calls = policyCalls(name, spans);
      const reason =
        allowlistViolation(calls, permitted, blocked) ??
        violation(calls, blocked, maxCalls, allowRepeated, maxConsecutive);
      const pass = reason === undefined;
      return { value: Number(pass), pass, reason: reason ?? `allowed ${calls.length} tool calls` };
    },
  };
}

function names(name: string, option: string, values: readonly string[]): Set<string> {
  if (!Array.isArray(values)) {
    throw new TypeError(
      `${name}: ${option} must be an array of non-empty names, got ${describeValue(values)}`,
    );
  }
  const result = new Set<string>();
  for (const tool of values) {
    if (typeof tool !== 'string' || tool === '') {
      throw new TypeError(
        `${name}: ${option} must contain non-empty names, got ${describeValue(tool)}`,
      );
    }
    result.add(tool);
  }
  return result;
}

function allowlistViolation(
  calls: readonly ToolCall[],
  allowed: ReadonlySet<string> | undefined,
  forbidden: ReadonlySet<string>,
): string | undefined {
  if (allowed === undefined) return undefined;
  for (const [index, call] of calls.entries()) {
    const name = call.name as string;
    if (!allowed.has(name)) {
      if (forbidden.has(name)) return `call ${index + 1}: forbidden tool ${describeValue(name)}`;
      return `call ${index + 1}: tool ${describeValue(name)} is not allowed`;
    }
  }
  return undefined;
}

/** Validate every name before deciding a policy verdict: malformed evidence is never a fail. */
function policyCalls(name: string, spans: readonly Span[]): ToolCall[] {
  const calls = toolCallsOf(spans);
  for (const [index, call] of calls.entries()) {
    if (call.name === null || call.name === '') {
      throw misuseError(
        `${name}: call ${index + 1} must have a name that is not empty, got ${describeValue(call.name)}`,
      );
    }
  }
  return calls;
}

function violation(
  calls: readonly ToolCall[],
  forbidden: ReadonlySet<string>,
  maxCalls: number | undefined,
  allowRepeated: boolean,
  maxConsecutive: number | undefined,
): string | undefined {
  if (maxCalls !== undefined && calls.length > maxCalls) {
    return `tool calls ${calls.length} exceed maximum ${maxCalls}`;
  }
  const track = repeatTracker(allowRepeated, maxConsecutive, calls.length);
  for (const [index, call] of calls.entries()) {
    const name = call.name as string;
    if (forbidden.has(name)) return `call ${index + 1}: forbidden tool ${describeValue(name)}`;
    const found = track?.(call, name, index);
    if (found !== undefined) return found;
  }
  return undefined;
}

function checkInteger(
  name: string,
  option: string,
  value: number | undefined,
  minimum: number,
): void {
  if (value !== undefined && !(Number.isInteger(value) && value >= minimum)) {
    throw new RangeError(
      `${name}: ${option} must be a finite integer of ${minimum} or more, got ${describeValue(value)}`,
    );
  }
}

/** Per call, in order: a repeated call (`allowRepeated: false`), then a loop (`maxConsecutive`). */
function repeatTracker(
  allowRepeated: boolean,
  maxConsecutive: number | undefined,
  total: number,
): ((call: ToolCall, name: string, index: number) => string | undefined) | undefined {
  const seen = allowRepeated ? undefined : new Set<string>();
  const loop = maxConsecutive === undefined ? undefined : loopCheck(maxConsecutive, total);
  if (seen === undefined && loop === undefined) return undefined;
  return (call, name, index) => {
    const identity = canonicalJson(call.hasArguments ? [name, call.arguments] : [name]);
    if (seen !== undefined) {
      if (seen.has(identity)) {
        return `call ${index + 1}: repeated tool ${describeValue(name)} with identical arguments`;
      }
      seen.add(identity);
    }
    return loop?.(identity, name);
  };
}

/**
 * Reads calls one at a time and returns the reason at the first call that ends a loop, else
 * undefined. A block of `period` calls occurs `max + 1` times in a row, ending at call `t`, exactly
 * when `run[period]` (the count of calls in a row equal to the call `period` before) reaches
 * `max * period`. Of the blocks that end at `t`, the shortest is reported. A block cannot be longer
 * than `total / (max + 1)`, which bounds the work by `total` times that.
 */
function loopCheck(
  max: number,
  total: number,
): ((identity: string, name: string) => string | undefined) | undefined {
  const maxPeriod = Math.floor(total / (max + 1));
  if (maxPeriod === 0) return undefined;
  const known = new Map<string, number>();
  const ids: number[] = [];
  const run: number[] = new Array<number>(maxPeriod + 1).fill(0);
  return (identity, name) => {
    let id = known.get(identity);
    if (id === undefined) {
      id = known.size;
      known.set(identity, id);
    }
    const t = ids.length;
    ids.push(id);
    for (let period = 1; period <= Math.min(t, maxPeriod); period++) {
      run[period] = id === ids[t - period] ? (run[period] as number) + 1 : 0;
      if ((run[period] as number) >= max * period) {
        const first = t - (max + 1) * period + 2;
        const span = `calls ${first}-${t + 1}`;
        const times = `with identical arguments ${max + 1} times in a row (maximum ${max})`;
        return period === 1
          ? `${span} repeat tool ${describeValue(name)} ${times}`
          : `${span} repeat the block of calls ${first}-${first + period - 1} ${times}`;
      }
    }
    return undefined;
  };
}
