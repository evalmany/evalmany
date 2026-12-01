import type { IncomingMessage } from 'node:http';
import { describeValue } from '@trialkit/core/util';
import {
  caseExpectsJson,
  configExpectsJson,
  fieldText,
  fieldUsesJson,
  preserveFormText,
} from '../form-field.js';
import type { JsonObject } from '../protocol.js';
import { normalizeCases } from '../value-diff.js';

const BODY_LIMIT = 16 * 1024 * 1024;

export class FormTooLargeError extends Error {}

export function formConfig(config: JsonObject, form: URLSearchParams): JsonObject {
  const next = structuredClone(config);
  for (const [index, [key, value]] of Object.entries(Object.entries(config))) {
    next[key] = formConfigValue(key, value, form, `config.${index}`);
  }
  return next;
}

function formConfigValue(
  key: string,
  value: unknown,
  form: URLSearchParams,
  name: string,
): unknown {
  const json = form.has(`${name}.json`);
  if (typeof value === 'boolean' && !json) return form.has(name);
  const text = form.get(name);
  if (typeof value === 'number' && !json) {
    if (text === null || text.trim() === '' || !Number.isFinite(Number(text))) {
      throw new Error(`${key} must be a finite number, got ${describeValue(text)}`);
    }
    return Number(text);
  }
  if (text === null) throw new Error(`${key} is missing`);
  if (typeof value === 'string' && !json) {
    return preserveFormText(value, text);
  }
  return JSON.parse(text) as unknown;
}

export function formCases(
  rows: readonly JsonObject[],
  form: URLSearchParams,
  editable: boolean,
): JsonObject[] {
  const cases = structuredClone(rows);
  if (editable) {
    for (const [index, row] of cases.entries()) updateCase(row, index, form);
  }
  return cases.length === 0 && !editable ? [] : normalizeCases(cases);
}

export function formCaseId(
  form: URLSearchParams,
  index: number,
  previous: unknown,
): string | undefined {
  const name = `case.${index}.id`;
  const text = form.get(name);
  if (text === null) return undefined;
  if (!form.has(`${name}.json`)) {
    return typeof previous === 'string' ? preserveFormText(previous, text) : text;
  }
  const id = JSON.parse(text) as unknown;
  if (typeof id !== 'string' || id.length === 0) {
    throw new Error(`${name} must be a non-empty string, got ${describeValue(id)}`);
  }
  return id;
}

function updateCase(row: JsonObject, index: number, form: URLSearchParams): void {
  const id = formCaseId(form, index, row['id']);
  if (id === undefined) throw new Error('Case id is missing');
  row['id'] = id;
  for (const part of ['input', 'expected', 'tags']) {
    const text = form.get(`case.${index}.${part}`);
    if (text === null) throw new Error(`Case ${id}: ${part} is missing`);
    const previous = row[part];
    if (
      typeof previous === 'string' &&
      part !== 'tags' &&
      !form.has(`case.${index}.${part}.json`)
    ) {
      row[part] = preserveFormText(previous, text);
    } else if (text.trim() === '' && part !== 'input') delete row[part];
    else row[part] = JSON.parse(text) as unknown;
  }
}

export function formSelection(form: URLSearchParams, count: number): number[] {
  const values = form.getAll('selected');
  const selected = values.map((value) => Number(value));
  if (
    values.some((value) => !/^(0|[1-9]\d*)$/.test(value)) ||
    selected.some((index) => !Number.isSafeInteger(index) || index >= count) ||
    new Set(selected).size !== selected.length
  ) {
    throw new Error('Invalid case selection');
  }
  return selected;
}

export function formTrials(form: URLSearchParams): number {
  const text = form.get('trials');
  const trials = Number(text);
  if (text === null || text.trim() === '' || !Number.isSafeInteger(trials) || trials < 1) {
    throw new Error(`trials must be an integer >= 1, got ${describeValue(text)}`);
  }
  return trials;
}

/** Refuse a loaded form that the browser cannot post within the request limit. */
export function ensureFormFits(
  config: JsonObject,
  cases: readonly JsonObject[],
  editable: boolean,
  trials: number,
): void {
  let bytes = 128; // Version and clicked-button fields.
  const add = (name: string, value: string) => {
    const normalized = value.replace(/\r\n|\r|\n/g, '\r\n');
    bytes += new URLSearchParams([[name, normalized]]).toString().length + 1;
    if (bytes > BODY_LIMIT) throw new Error('Loaded data produces a form larger than 16 MiB');
  };
  for (const [index, value] of Object.values(config).entries()) {
    const name = `config.${index}`;
    const json = fieldUsesJson(value, configExpectsJson(value));
    if (typeof value !== 'boolean') add(name, fieldText(value, json));
    else if (value) add(name, 'on');
    if (json) add(`${name}.json`, '1');
  }
  add('trials', String(trials));
  for (const [index, row] of cases.entries()) {
    add('selected', String(index));
    if (!editable) continue;
    for (const part of ['id', 'input', 'expected', 'tags']) {
      const name = `case.${index}.${part}`;
      const value = row[part];
      const json = fieldUsesJson(value, caseExpectsJson(part, value));
      add(name, fieldText(value, json));
      if (json) add(`${name}.json`, '1');
    }
  }
}

export async function readForm(request: IncomingMessage): Promise<URLSearchParams> {
  if (
    request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !==
    'application/x-www-form-urlencoded'
  )
    throw new Error('Expected form data');
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    bytes += data.length;
    if (bytes > BODY_LIMIT) {
      request.resume();
      throw new FormTooLargeError('Form is too large');
    }
    chunks.push(data);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}
