import { describeValue } from './text.js';
import type { TokenUsage } from './types.js';

/** A JSON value that a decision model can read. */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** A named, bounded question about the request state. */
export type DecisionQuestion =
  | { kind: 'yesNo'; name: string; text: string }
  | { kind: 'score'; name: string; text: string; levels: readonly string[] }
  | { kind: 'choice'; name: string; text: string; options: readonly string[] };

export interface DecisionRequest {
  state: JsonValue;
  questions: readonly DecisionQuestion[];
}

export type DecisionAnswer =
  | { kind: 'yesNo'; name: string; probability: number }
  | { kind: 'score'; name: string; probabilities: readonly number[]; confidence?: number }
  | {
      kind: 'choice';
      name: string;
      probabilities: Readonly<Record<string, number>>;
      confidence?: number;
    };

export interface DecisionReply {
  model: string;
  answers: readonly DecisionAnswer[];
  usage?: TokenUsage;
}

export interface DecisionClient {
  readonly id: string;
  decide(request: DecisionRequest, signal?: AbortSignal): Promise<DecisionReply>;
}

/** Adapts a function to the decision port. */
export function fromDecisionFunction(
  id: string,
  decide: (
    request: DecisionRequest,
    signal?: AbortSignal,
  ) => DecisionReply | Promise<DecisionReply>,
): DecisionClient {
  if (typeof id !== 'string' || id === '')
    throw new TypeError(
      `fromDecisionFunction: id must be a non-empty string, got ${describeValue(id)}`,
    );
  if (typeof decide !== 'function')
    throw new TypeError(
      `fromDecisionFunction: decide must be a function, got ${describeValue(decide)}`,
    );
  return { id, decide: async (request, signal) => decide(request, signal) };
}
