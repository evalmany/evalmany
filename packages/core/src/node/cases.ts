import { createReadStream } from 'node:fs';
import { extname } from 'node:path';
import { addCase, problem } from '../cases.js';
import { describeValue } from '../text.js';
import type { EvalCase, Metadata } from '../types.js';
import { contentLines, isSystemError, parseJsonLine, Unreadable } from './read.js';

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
  let last: number;
  try {
    last =
      format === '.jsonl'
        ? await readJsonCases(path, cases, ids)
        : await readCsvCases(path, cases, ids);
  } catch (error) {
    if (error instanceof Unreadable || isSystemError(error)) {
      throw new Error(`${path}: cannot read the file`, {
        cause: error instanceof Unreadable ? error.cause : error,
      });
    }
    throw error;
  }
  if (cases.length === 0) throw problem(path, last || 1, 'the file has no cases');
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
