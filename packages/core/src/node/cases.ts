import { createReadStream } from 'node:fs';
import { extname } from 'node:path';
import { canonicalCases } from '../hash.js';
import type { EvalCase, Metadata } from '../types.js';
import { describeValue, errorMessage, isPlainObject } from '../util.js';
import { validateCase } from '../validate.js';
import { contentLines, isSystemError, parseJsonLine } from './read.js';

const CASE_FIELDS: Record<string, true> = {
  id: true,
  input: true,
  expected: true,
  tags: true,
  metadata: true,
  skip: true,
  xfail: true,
};
const OPTIONAL_CASE_FIELDS = ['expected', 'tags', 'metadata', 'skip', 'xfail'] as const;

/** Reads one JSON Lines or CSV file into cases, in file order. The extension chooses the format. */
export async function readCases(path: string): Promise<EvalCase<unknown, unknown>[]> {
  if (typeof path !== 'string' || path === '') {
    throw new TypeError(`readCases: path must be a non-empty string, got ${describeValue(path)}`);
  }
  const format = extname(path);
  if (format !== '.jsonl' && format !== '.csv') {
    throw new TypeError(`readCases: expected a .jsonl or .csv file, got ${describeValue(path)}`);
  }
  const cases: EvalCase<unknown, unknown>[] = [];
  const ids = new Set<string>();
  const last =
    format === '.jsonl'
      ? await readJsonCases(path, cases, ids)
      : await readCsvCases(path, cases, ids);
  if (cases.length === 0) throw problem(path, last || 1, 'the file has no cases');
  return cases;
}

/**
 * Validates parsed case rows with the same rules as `readCases`. `lines`, when supplied, gives the
 * one-based source line of each row; otherwise validation problems name line 1.
 */
export function casesFromRows(
  rows: unknown,
  path: string,
  lines?: readonly number[],
): EvalCase<unknown, unknown>[] {
  if (typeof path !== 'string' || path === '') {
    throw new TypeError(
      `casesFromRows: path must be a non-empty string, got ${describeValue(path)}`,
    );
  }
  if (!Array.isArray(rows)) throw problem(path, 1, 'cases must be an array');
  if (
    lines !== undefined &&
    !(
      Array.isArray(lines) &&
      lines.length === rows.length &&
      lines.every((line) => Number.isSafeInteger(line) && line > 0)
    )
  ) {
    throw new TypeError(
      `casesFromRows: lines must be one positive integer per row, got ${describeValue(lines)}`,
    );
  }
  const cases: EvalCase<unknown, unknown>[] = [];
  const ids = new Set<string>();
  for (const [index, value] of rows.entries()) {
    addCase(path, lines?.[index] ?? 1, value, cases, ids);
  }
  if (cases.length === 0) throw problem(path, 1, 'the file has no cases');
  return cases;
}

async function readJsonCases(
  path: string,
  cases: EvalCase<unknown, unknown>[],
  ids: Set<string>,
): Promise<number> {
  let last = 0;
  for await (const { number, text } of contentLines(path)) {
    last = number;
    const parsed = parseJsonLine(text);
    if (parsed.reason !== undefined) throw problem(path, number, parsed.reason);
    addCase(path, number, parsed.value, cases, ids);
  }
  return last;
}

async function readCsvCases(
  path: string,
  cases: EvalCase<unknown, unknown>[],
  ids: Set<string>,
): Promise<number> {
  let header: string[] | undefined;
  let last = 0;
  for await (const { number, fields } of csvRows(path)) {
    last = number;
    if (header === undefined) {
      header = fields;
      if (new Set(header).size !== header.length) {
        throw problem(path, number, 'CSV header has duplicate columns');
      }
      if (!(header.includes('id') && header.includes('input'))) {
        throw problem(path, number, 'CSV header must include id and input');
      }
    } else {
      addCase(path, number, csvCase(path, number, header, fields), cases, ids);
    }
  }
  if (header === undefined) throw problem(path, 1, 'the file has no header');
  return last;
}

function csvCase(path: string, number: number, header: string[], fields: string[]): unknown {
  if (fields.length !== header.length) {
    throw problem(path, number, `CSV row has ${fields.length} fields, expected ${header.length}`);
  }
  const result: EvalCase<unknown, unknown> = { id: '', input: '' };
  let metadata: Metadata | undefined;
  for (const [index, name] of header.entries()) {
    const value = fields[index] as string;
    switch (name) {
      case 'id':
        result.id = value;
        break;
      case 'input':
        result.input = value;
        break;
      case 'expected':
        if (value !== '') result.expected = value;
        break;
      case 'tags':
        if (value !== '') result.tags = value.split(';');
        break;
      default:
        metadata ??= Object.create(null) as Metadata;
        metadata[name] = value;
    }
  }
  if (metadata !== undefined) result.metadata = metadata;
  return result;
}

function problem(path: string, line: number, reason: string): TypeError {
  return new TypeError(`${path}:${line}: ${reason}`);
}

function addCase(
  path: string,
  line: number,
  value: unknown,
  cases: EvalCase<unknown, unknown>[],
  ids: Set<string>,
): void {
  const index = cases.length;
  try {
    validateCase(index, value);
    const record = value as Record<string, unknown>;
    for (const key in record) {
      if (Object.hasOwn(record, key) && !Object.hasOwn(CASE_FIELDS, key)) {
        throw new TypeError(`dataset.cases[${index}] has unknown field "${key}"`);
      }
    }
    if (!Object.hasOwn(record, 'input')) {
      throw new TypeError(`dataset.cases[${index}].input is required`);
    }
    const { metadata } = record;
    if (metadata != null && !validMetadata(metadata)) {
      throw new TypeError(
        `dataset.cases[${index}].metadata must be an object of strings, numbers or booleans, got ${describeValue(metadata)}`,
      );
    }
    const { id } = record as { id: string };
    if (ids.has(id)) {
      throw new TypeError(`dataset "${path}" has two cases with id "${id}"`);
    }
    // The dataset hash checks the same value and nesting limits, including non-finite doubles.
    try {
      canonicalCases({ cases: [record as unknown as EvalCase<unknown, unknown>] });
    } catch (error) {
      throw new TypeError(
        errorMessage(error).replace('dataset.cases[0]', `dataset.cases[${index}]`),
      );
    }
    for (const key of OPTIONAL_CASE_FIELDS) {
      if (record[key] === null) delete record[key];
    }
    ids.add(id);
    cases.push(record as unknown as EvalCase<unknown, unknown>);
  } catch (error) {
    throw problem(path, line, errorMessage(error));
  }
}

function validMetadata(value: unknown): value is Metadata {
  if (!isPlainObject(value)) return false;
  for (const name in value) {
    if (!Object.hasOwn(value, name)) continue;
    const item = value[name];
    if (
      typeof item !== 'string' &&
      typeof item !== 'boolean' &&
      !(typeof item === 'number' && Number.isFinite(item))
    ) {
      return false;
    }
  }
  return true;
}

interface CsvState {
  line: number;
  rowLine: number;
  previousCR: boolean;
  quoted: boolean;
  afterQuote: boolean;
  fields: string[];
  cell: string[];
}

/** CSV rows keep line ends inside quotes. `number` is the row's first physical line. */
async function* csvRows(path: string): AsyncGenerator<{ number: number; fields: string[] }> {
  const input = createReadStream(path, 'utf8');
  const state: CsvState = {
    line: 1,
    rowLine: 1,
    previousCR: false,
    quoted: false,
    afterQuote: false,
    fields: [],
    cell: [],
  };
  let first = true;
  try {
    for await (const chunk of input) {
      const text = first ? (chunk as string).replace(/^\uFEFF/, '') : (chunk as string);
      first = false;
      for (const char of text) {
        const row = csvStep(state, char, path);
        if (row !== undefined) yield row;
      }
    }
    const last = finishCsv(state, path);
    if (last !== undefined) yield last;
  } catch (error) {
    if (isSystemError(error)) {
      throw problem(path, state.line, `cannot read the file (${errorMessage(error)})`);
    }
    throw error;
  } finally {
    input.destroy();
  }
}

function finishCsv(
  state: CsvState,
  path: string,
): { number: number; fields: string[] } | undefined {
  if (state.quoted) throw problem(path, state.rowLine, 'unterminated quoted field');
  if (state.fields.length === 0 && state.cell.length === 0 && !state.afterQuote) return undefined;
  state.fields.push(state.cell.join(''));
  return { number: state.rowLine, fields: state.fields };
}

function csvStep(
  state: CsvState,
  char: string,
  path: string,
): { number: number; fields: string[] } | undefined {
  const wasCR = state.previousCR;
  state.previousCR = char === '\r';
  if (char === '\r' || (char === '\n' && !wasCR)) state.line++;
  if (char === '\n' && wasCR && !state.quoted) return undefined;
  if (!state.quoted && (char === ',' || char === '\r' || char === '\n')) {
    return csvSeparator(state, char);
  }
  appendCsvChar(state, char, path);
  return undefined;
}

function csvSeparator(
  state: CsvState,
  char: string,
): { number: number; fields: string[] } | undefined {
  const blank = state.fields.length === 0 && state.cell.length === 0 && !state.afterQuote;
  if (!blank || char === ',') state.fields.push(state.cell.join(''));
  state.cell = [];
  state.afterQuote = false;
  if (char === ',') return undefined;
  const row = { number: state.rowLine, fields: state.fields };
  state.fields = [];
  state.rowLine = state.line;
  return row;
}

function appendCsvChar(state: CsvState, char: string, path: string): void {
  if (state.quoted) {
    if (char === '"') {
      state.quoted = false;
      state.afterQuote = true;
    } else {
      state.cell.push(char);
    }
    return;
  }
  if (state.afterQuote) {
    if (char !== '"')
      throw problem(path, state.rowLine, 'unexpected character after closing quote');
    state.cell.push('"');
    state.quoted = true;
    state.afterQuote = false;
    return;
  }
  if (char === '"') {
    if (state.cell.length > 0) {
      throw problem(path, state.rowLine, 'unexpected quote in unquoted field');
    }
    state.quoted = true;
    return;
  }
  state.cell.push(char);
}
