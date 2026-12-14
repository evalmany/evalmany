import type { ModelClient } from '@trialkit/core';
import { describeValue, misuseError } from '@trialkit/core/util';

/** True for an object with a string `id` and a `generate` function: what a caller of the model needs. */
export function isModelClient(value: unknown): value is ModelClient {
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'string' &&
    'generate' in value &&
    typeof value.generate === 'function'
  );
}

/** Shared judge/generation temperature rule; unset means no request field. */
export function temperatureOption(subject: string, value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number' && value >= 0 && value <= 2) return value;
  throw new RangeError(
    `${subject}: temperature must be a number from 0 to 2, got ${describeValue(value)}`,
  );
}

/** Judge-owned text must be valid Unicode before any model call. */
export function checkWellFormed(option: string, text: string): void {
  if (!text.isWellFormed()) {
    throw misuseError(
      `${option} must be a string without a lone surrogate, got ${describeValue(text)}`,
    );
  }
}

/**
 * An option that is text: nonblank (ECMAScript whitespace) and well-formed. A value that is not
 * text is misuse, and `describe` words it in the message.
 */
export function nonblankText(
  who: string,
  option: string,
  value: unknown,
  describe: (value: unknown) => string = describeValue,
): string {
  if (typeof value === 'string' && value.trim() !== '') {
    checkWellFormed(`${who}: ${option}`, value);
    return value;
  }
  throw misuseError(`${who}: ${option} must be a nonblank string, got ${describe(value)}`);
}
