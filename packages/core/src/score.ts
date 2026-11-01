import type { ScoreValue } from './types.js';
import { describeValue } from './util.js';

const VALUE_RULES = {
  /** The value of a scorer: from 0 to 1, as the event schema says. */
  unit: { allows: (value: number) => value >= 0 && value <= 1, text: 'from 0 to 1' },
  /** The value of a set check: any finite number, as the event schema says. */
  finite: { allows: Number.isFinite, text: 'a finite number' },
} as const;

/**
 * Checks a score that user code returned. A valid score is an object with a `value` that the rule
 * allows, a boolean `pass` and, when it has one, a string `reason`. Returns the score with only its
 * known fields, or `problem`, a text that fits after `returned`: `value 2; it must be from 0 to 1`.
 * A scorer and a set check go through this one check, so that no result reaches an event that the
 * schema refuses.
 */
export function parseScore(
  result: unknown,
  rule: keyof typeof VALUE_RULES,
): { score: ScoreValue } | { problem: string } {
  if (typeof result !== 'object' || result === null) {
    return { problem: `${describeValue(result)}; it must be an object with value and pass` };
  }
  const { value, pass, reason, data }: Partial<Record<keyof ScoreValue, unknown>> = result;
  const { allows, text } = VALUE_RULES[rule];
  if (typeof value !== 'number' || !allows(value)) {
    return { problem: `value ${describeValue(value)}; it must be ${text}` };
  }
  if (typeof pass !== 'boolean') {
    return { problem: `pass ${describeValue(pass)}; it must be a boolean` };
  }
  if (reason !== undefined && typeof reason !== 'string') {
    return { problem: `reason ${describeValue(reason)}; it must be a string` };
  }
  return {
    score: {
      value,
      pass,
      ...(reason !== undefined && { reason }),
      ...(data !== undefined && { data }),
    },
  };
}
