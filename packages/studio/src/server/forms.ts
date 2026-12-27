import type { IncomingMessage } from 'node:http';
import { describeValue } from '@evalmany/core/util';
import { CASE_VALUES, caseField, configField, type FormField, FormIndex } from '../form-field.js';
import type { JsonObject } from '../protocol.js';
import { normalizeCases } from '../value-diff.js';

const BODY_LIMIT = 16 * 1024 * 1024;

export class FormTooLargeError extends Error {}

export function formConfig(config: JsonObject, form: FormIndex): JsonObject {
  const next = { ...config };
  for (const [index, [key, value]] of Object.entries(config).entries()) {
    next[key] = configField(index, value, form).decode(key);
  }
  return next;
}

export function formCases(rows: readonly JsonObject[], form: FormIndex): JsonObject[] {
  return normalizeCases(
    rows.map((row, index) => {
      const next = { ...row };
      updateCase(next, index, form);
      return next;
    }),
  );
}

export function formCaseId(form: FormIndex, index: number, previous: unknown): string | undefined {
  const field = caseField(index, 'id', previous, form);
  if (field.submitted == null) return undefined;
  const id = field.decode(field.name);
  if (typeof id !== 'string' || (field.kind === 'json' && id === '')) {
    throw new Error(`${field.name} must be a non-empty string, got ${describeValue(id)}`);
  }
  return id;
}

function updateCase(row: JsonObject, index: number, form: FormIndex): void {
  const id = formCaseId(form, index, row['id']);
  if (id === undefined) throw new Error('Case id is missing');
  row['id'] = id;
  for (const part of CASE_VALUES) {
    const field = caseField(index, part, row[part], form);
    const value = field.decode(`Case ${id}: ${part}`, part !== 'input');
    if (value === undefined) delete row[part];
    else row[part] = value;
  }
}

export function formSelection(form: FormIndex, count: number): number[] {
  const values = form.selected;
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

export function formTrials(form: FormIndex): number {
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
  const addControl = (field: FormField) => {
    const { kind, text } = field.display();
    if (kind !== 'checkbox' || text !== '') add(field.name, text);
    if (kind === 'json') add(`${field.name}.json`, '1');
  };
  for (const [index, value] of Object.values(config).entries()) {
    addControl(configField(index, value));
  }
  add('trials', String(trials));
  for (const [index, row] of cases.entries()) {
    add('selected', String(index));
    if (!editable) continue;
    addControl(caseField(index, 'id', row['id']));
    for (const part of CASE_VALUES) addControl(caseField(index, part, row[part]));
  }
}

export async function readForm(request: IncomingMessage): Promise<FormIndex> {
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
  return new FormIndex(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
}
