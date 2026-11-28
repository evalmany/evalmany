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

/** JSON state and named questions sent to the decision client. Question names must be distinct. */
export interface DecisionRequest {
  state: JsonValue;
  questions: readonly DecisionQuestion[];
}

/**
 * An answer with the requested question name and kind. Score probabilities follow `levels` order.
 * Choice probabilities have exactly the requested option keys. Probabilities and optional
 * confidence are finite values in [0, 1]. A distribution sums to 1 within `1e-6`.
 */
export type DecisionAnswer =
  | { kind: 'yesNo'; name: string; probability: number }
  | { kind: 'score'; name: string; probabilities: readonly number[]; confidence?: number }
  | {
      kind: 'choice';
      name: string;
      probabilities: Readonly<Record<string, number>>;
      confidence?: number;
    };

/** The reply model and exactly one answer per question name; answer order does not matter. */
export interface DecisionReply {
  model: string;
  answers: readonly DecisionAnswer[];
  usage?: TokenUsage;
}

/** An app-owned decision client. See `spec/decisions.md` for the full protocol. */
export interface DecisionClient {
  /** The requested client identity; the reply records the model that answered separately. */
  readonly id: string;
  /** Stop work when `signal` aborts and reject the call. */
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
