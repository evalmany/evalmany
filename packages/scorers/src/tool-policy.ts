import { type Scorer, type Span, type ToolCall, toolCalls } from '@trialkit/core';
import { canonicalJson, describeValue, misuseError } from '@trialkit/core/util';

export interface ToolPolicyOptions {
  /** Name of the scorer. Default: `tool-policy`. */
  name?: string | undefined;
  /** Tool names that must not occur. Case-sensitive. Default: `[]`. */
  forbidden?: readonly string[] | undefined;
  /** Maximum number of recorded tool calls, including errors. Default: no limit. */
  maxCalls?: number | undefined;
  /** Whether the same name and canonical JSON arguments may recur. Default: `true`. */
  allowRepeated?: boolean | undefined;
}

/** Enforces limits on recorded tool calls. At least one restriction must be active. */
export function toolPolicy(options: ToolPolicyOptions = {}): Scorer<unknown, unknown> {
  const { name = 'tool-policy', forbidden = [], maxCalls, allowRepeated = true } = options;
  if (typeof name !== 'string' || name === '') {
    throw new TypeError(`toolPolicy: name must be a non-empty string, got ${describeValue(name)}`);
  }
  if (!Array.isArray(forbidden)) {
    throw new TypeError(
      `${name}: forbidden must be an array of non-empty names, got ${describeValue(forbidden)}`,
    );
  }
  const blocked = new Set<string>();
  for (const tool of forbidden) {
    if (typeof tool !== 'string' || tool === '') {
      throw new TypeError(
        `${name}: forbidden must contain non-empty names, got ${describeValue(tool)}`,
      );
    }
    blocked.add(tool);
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
  if (blocked.size === 0 && maxCalls === undefined && allowRepeated) {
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
      const reason = violation(calls, spans, blocked, maxCalls, allowRepeated);
      const pass = reason === undefined;
      return { value: Number(pass), pass, reason: reason ?? `allowed ${calls.length} tool calls` };
    },
  };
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
