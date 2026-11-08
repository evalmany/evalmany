import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { casesFromRows, type EvalCase } from '@trialkit/core';
import { describeValue, errorMessage, isPlainObject } from '@trialkit/core/util';

export const MAX_CASE_FILE_DEPTH = 64;
export const CASE_FILE_TOO_DEEP = `nested deeper than ${MAX_CASE_FILE_DEPTH} levels`;
export function problem(path: string, line: number, reason: string): TypeError {
  return new TypeError(`${path}:${line}: ${reason}`);
}

export function readCaseText(reader: string, path: string): string {
  if (typeof path !== 'string' || path === '') {
    throw new TypeError(`${reader}: path must be a non-empty string, got ${describeValue(path)}`);
  }
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    throw problem(path, 1, `cannot read the file (${errorMessage(error)})`);
  }
}

export function casesFromDocument(
  value: unknown,
  path: string,
  lines?: readonly number[],
): EvalCase<unknown, unknown>[] {
  if (!(isPlainObject(value) && Object.hasOwn(value, 'cases'))) {
    throw problem(path, 1, 'the document must be a mapping with a cases array');
  }
  for (const key of Object.keys(value)) {
    if (key !== 'cases')
      throw problem(path, 1, `the document has unknown key ${JSON.stringify(key)}`);
  }
  const { cases } = value;
  return casesFromRows(cases, { source: path, ...(lines !== undefined && { lines }) });
}

export function optionalParser<T>(reader: string, name: string, install: string): T {
  try {
    const modulePath =
      typeof __filename === 'string' ? __filename : join(process.cwd(), 'package.json');
    return createRequire(modulePath)(name) as T;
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
