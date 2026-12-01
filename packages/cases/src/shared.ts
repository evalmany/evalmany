import { readFileSync } from 'node:fs';
import { casesFromRows, type EvalCase } from '@trialkit/core';
import { MAX_CASE_FILE_DEPTH } from '@trialkit/core/internal';
import { describeValue, isPlainObject } from '@trialkit/core/util';
import { requireFromModule } from './parser.cjs';

export const CASE_FILE_TOO_DEEP = `nested deeper than ${MAX_CASE_FILE_DEPTH} levels`;
export function problem(path: string, line: number, reason: string): TypeError {
  return new TypeError(`${path}:${line}: ${reason}`);
}

export function readCaseText(reader: string, path: string): string {
  if (typeof path !== 'string' || path === '') {
    throw new TypeError(`${reader}: path must be a non-empty string, got ${describeValue(path)}`);
  }
  try {
    return readFileSync(path, 'utf8').replace(/^\ufeff/, '');
  } catch (error) {
    throw new Error(`${path}: cannot read the file`, { cause: error });
  }
}

export function casesFromDocument<I = unknown, E = unknown>(
  value: unknown,
  path: string,
  lines?: readonly number[],
): EvalCase<I, E>[] {
  if (!(isPlainObject(value) && Object.hasOwn(value, 'cases'))) {
    throw problem(path, 1, 'the document must be a mapping with a cases array');
  }
  for (const key of Object.keys(value)) {
    if (key !== 'cases')
      throw problem(path, 1, `the document has unknown key ${JSON.stringify(key)}`);
  }
  const { cases } = value;
  return casesFromRows<I, E>(cases, { source: path, ...(lines !== undefined && { lines }) });
}

export function optionalParser<T>(reader: string, name: string, install: string): T {
  try {
    return requireFromModule(name) as T;
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      'message' in error &&
      error.code === 'MODULE_NOT_FOUND' &&
      typeof error.message === 'string' &&
      error.message.includes(`'${name}'`)
    ) {
      throw new Error(`${reader}: optional peer "${name}" is required; install it with ${install}`);
    }
    throw error;
  }
}
