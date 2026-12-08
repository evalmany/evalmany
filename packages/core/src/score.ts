import {
  CHECK_DATA_LEVELS,
  eventText,
  freezeRecorded,
  NotJson,
  SCORER_DATA_LEVELS,
} from './json.js';
import { describeValue, errorMessage } from './text.js';
import type { ScoreArgs, Scorer, ScoreValue } from './types.js';

/**
 * A scorer as core validated it, with the name, the version and the `score` that it had then. A
 * scorer can change itself while it scores; core records and runs what it validated once. `score`
 * still runs on the scorer, as its receiver.
 */
export function pinScorer<I, O, E>(
  scorer: Scorer<I, O, E>,
  name: string,
  version: string,
  score: Scorer<I, O, E>['score'],
): Scorer<I, O, E> {
  return Object.freeze({
    name,
    version,
    score: (args: ScoreArgs<I, O, E>) => Reflect.apply(score, scorer, [args]),
  });
}

// `levels` is how many levels of its event hold the `data` of a score, for the limit of the depth
// (see `json.ts`): a scorer's score is in the `scores` of a `TrialCompleted` event, and the score of
// a set check is in a `CheckCompleted` event.
const VALUE_RULES = {
  /** The value of a scorer: from 0 to 1, as the event schema says. */
  unit: {
    allows: (value: number) => value >= 0 && value <= 1,
    text: 'from 0 to 1',
    levels: SCORER_DATA_LEVELS,
  },
  /** The value of a set check: any finite number, as the event schema says. */
  finite: { allows: Number.isFinite, text: 'a finite number', levels: CHECK_DATA_LEVELS },
} as const;

/**
 * Checks a score that user code returned. A valid score is an object with a `value` that the rule
 * allows, a boolean `pass`, when it has one a string `reason`, and when it has one a `data` that is
 * JSON (an event holds it, and a reporter writes every event). Returns the score with only its
 * known fields, or `problem`, a text that fits after `returned`: `value 2; it must be from 0 to 1`.
 * A scorer and a set check go through this one check, so that no result reaches an event that the
 * schema refuses.
 */
export function parseScore(
  result: unknown,
  rule: keyof typeof VALUE_RULES,
): { score: ScoreValue } | { problem: string } {
  try {
    return readScore(result, rule);
  } catch (error) {
    return {
      problem: `an unreadable score (${errorMessage(error)}); return readable value, pass and JSON data`,
    };
  }
}

function readScore(
  result: unknown,
  rule: keyof typeof VALUE_RULES,
): { score: ScoreValue } | { problem: string } {
  if (typeof result !== 'object' || result === null) {
    return { problem: `${describeValue(result)}; it must be an object with value and pass` };
  }
  const { value, pass, reason, data }: Partial<Record<keyof ScoreValue, unknown>> = result;
  const { allows, text, levels } = VALUE_RULES[rule];
  if (typeof value !== 'number' || !allows(value)) {
    return { problem: `value ${describeValue(value)}; it must be ${text}` };
  }
  if (typeof pass !== 'boolean') {
    return { problem: `pass ${describeValue(pass)}; it must be a boolean` };
  }
  if (reason != null && typeof reason !== 'string') {
    return { problem: `reason ${describeValue(reason)}; it must be a string` };
  }
  let snapshot: unknown;
  if (data != null) {
    try {
      snapshot = freezeRecorded(JSON.parse(eventText(data, levels, true)) as unknown);
    } catch (error) {
      if (!(error instanceof NotJson)) throw error;
      return { problem: `data ${describeValue(data)}; it must be JSON: ${error.reason}` };
    }
  }
  return {
    score: {
      value,
      pass,
      ...(reason != null && { reason }),
      ...(data != null && { data: snapshot }),
    },
  };
}
