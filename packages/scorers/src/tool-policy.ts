import { type Scorer, type Span, type ToolCall, toolCalls } from '@trialkit/core';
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
}

/** Enforces limits on recorded tool calls. At least one restriction must be active. */
export function toolPolicy(options: ToolPolicyOptions = {}): Scorer<unknown, unknown> {
  const { name = 'tool-policy', allowed, forbidden = [], maxCalls, allowRepeated = true } = options;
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
  if (maxCalls !== undefined && !(Number.isInteger(maxCalls) && maxCalls >= 0)) {
    throw new RangeError(
      `${name}: maxCalls must be a finite integer of 0 or more, got ${describeValue(maxCalls)}`,
    );
  }
  if (typeof allowRepeated !== 'boolean') {
    throw new TypeError(
      `${name}: allowRepeated must be a boolean, got ${describeValue(allowRepeated)}`,
    );
  }
  if (permitted === undefined && blocked.size === 0 && maxCalls === undefined && allowRepeated) {
    throw new TypeError(`${name}: set at least one restriction`);
  }
  return {
    name,
    version: '1',
    score({ spans }) {
      if (spans === undefined || spans.length === 0) {
        throw misuseError(`${name}: recorded spans are required`);
      }
      const calls = policyCalls(name, spans);
      const reason =
        allowlistViolation(calls, permitted, blocked) ??
        violation(calls, spans, blocked, maxCalls, allowRepeated);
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
  const calls = toolCalls(spans);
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
  spans: readonly Span[],
  forbidden: ReadonlySet<string>,
  maxCalls: number | undefined,
  allowRepeated: boolean,
): string | undefined {
  if (maxCalls !== undefined && calls.length > maxCalls) {
    return `tool calls ${calls.length} exceed maxCalls ${maxCalls}`;
  }
  const seen = allowRepeated ? undefined : new Set<string>();
  for (const [index, call] of calls.entries()) {
    const name = call.name as string;
    if (forbidden.has(name)) return `call ${index + 1}: forbidden tool ${describeValue(name)}`;
    if (seen === undefined) continue;
    const attributes = spans[call.index]?.attributes ?? {};
    const identity = canonicalJson(
      Object.hasOwn(attributes, 'gen_ai.tool.call.arguments') ? [name, call.arguments] : [name],
    );
    if (seen.has(identity)) {
      return `call ${index + 1}: repeated tool ${describeValue(name)} with identical arguments`;
    }
    seen.add(identity);
  }
  return undefined;
}
