import { optionNames, rejectUnknownKeys } from '@evalmany/core/internal';
import { describeValue, isPlainObject, trimText } from '@evalmany/core/util';
import { checkWellFormed } from './options.js';

/** An inclusive integer score range and the evidence that belongs in that range. */
export interface ScoreBand {
  min: number;
  max: number;
  description: string;
}

const BAND_OPTIONS = optionNames<ScoreBand>({ min: true, max: true, description: true });

export function stepsText(subject: string, option: string, value: unknown): string {
  if (typeof value !== 'string' || trimText(value) === '') {
    throw new TypeError(
      `${subject}: ${option} must be a nonblank string, got ${describeValue(value)}`,
    );
  }
  checkWellFormed(`${subject}: ${option}`, value);
  return value;
}

/** Copies and validates application policy once, before any model call. */
export function frozenSteps(subject: string, value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError(`${subject}: steps must be a nonempty array, got ${describeValue(value)}`);
  }
  return Object.freeze(
    Array.from(value, (step, index) => stepsText(subject, `steps[${index}]`, step)),
  );
}

export function scoreBands(subject: string, value: unknown): readonly Readonly<ScoreBand>[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError(
      `${subject}: scoreBands must be a nonempty array, got ${describeValue(value)}`,
    );
  }
  const occupied = new Set<number>();
  return Object.freeze(
    Array.from(value, (band: unknown, index) => {
      const where = `${subject}: scoreBands[${index}]`;
      if (!isPlainObject(band))
        throw new TypeError(`${where} must be an object, got ${describeValue(band)}`);
      rejectUnknownKeys(where, band, BAND_OPTIONS);
      const min = gradeBound(where, 'min', band['min']);
      const max = gradeBound(where, 'max', band['max']);
      const description = stepsText(where, 'description', band['description']);
      if (min > max) throw new RangeError(`${where}: min must be <= max, got ${min} > ${max}`);
      for (let grade = min; grade <= max; grade++) {
        if (occupied.has(grade))
          throw new RangeError(`${where}: scoreBands overlap at grade ${grade}`);
        occupied.add(grade);
      }
      return Object.freeze({ min, max, description });
    }),
  );
}

function gradeBound(subject: string, option: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 10) {
    throw new RangeError(
      `${subject}: ${option} must be an integer from 1 to 10, got ${describeValue(value)}`,
    );
  }
  return value;
}

export function stepsThreshold(subject: string, value: unknown): number {
  if (value === undefined) return 0.5;
  if (typeof value !== 'number' || !(value >= 0 && value <= 1)) {
    throw new RangeError(
      `${subject}: threshold must be a number from 0 to 1, got ${describeValue(value)}`,
    );
  }
  return value;
}

export function stepsStrict(subject: string, value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean')
    throw new TypeError(`${subject}: strict must be a boolean, got ${describeValue(value)}`);
  return value;
}

export function gradeInBands(grade: number, bands: readonly Readonly<ScoreBand>[]): boolean {
  return bands.length === 0 || bands.some(({ min, max }) => grade >= min && grade <= max);
}
