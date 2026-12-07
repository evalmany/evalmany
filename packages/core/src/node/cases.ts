import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { addCase, problem } from '../cases.js';
import { parseJsonLine } from '../json.js';
import { describeValue } from '../text.js';
import type { EvalCase, Metadata } from '../types.js';

/** Reads one JSON Lines or CSV file into cases, in file order. The extension chooses the format. */
export function readCases<I = unknown, E = unknown>(path: string): EvalCase<I, E>[] {
  if (typeof path !== 'string' || path === '') {
    throw new TypeError(`readCases: path must be a non-empty string, got ${describeValue(path)}`);
  }
  const format = extname(path);
  if (format !== '.jsonl' && format !== '.csv') {
    throw new TypeError(`readCases: expected a .jsonl or .csv file, got ${describeValue(path)}`);
  }
  const cases: EvalCase<unknown, unknown>[] = [];
  const ids = new Set<string>();
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`${path}: cannot read the file`, { cause: error });
  }
  if (text.startsWith('\uFEFF')) text = text.slice(1);
  const last =
    format === '.jsonl'
      ? readJsonCases(path, text, cases, ids)
      : readCsvCases(path, text, cases, ids);
  if (cases.length === 0) throw problem(path, last || 1, 'the file has no cases');
  return cases as EvalCase<I, E>[];
}

function readJsonCases(
  path: string,
  text: string,
  cases: EvalCase<unknown, unknown>[],
  ids: Set<string>,
): number {
  let last = 0;
  let number = 0;
  let start = 0;
  const lineEnd = /\r\n|\n|\r/g;
  for (let end = lineEnd.exec(text); end !== null; end = lineEnd.exec(text)) {
    number++;
    if (addJsonLine(path, number, text.slice(start, end.index), cases, ids)) last = number;
    start = end.index + end[0].length;
  }
  if (start < text.length) {
    number++;
    if (addJsonLine(path, number, text.slice(start), cases, ids)) last = number;
  }
  return last;
}

function addJsonLine(
  path: string,
  number: number,
  text: string,
  cases: EvalCase<unknown, unknown>[],
  ids: Set<string>,
): boolean {
  if (/^[ \t]*$/.test(text)) return false;
  const parsed = parseJsonLine(text);
  if (parsed.reason !== undefined) throw problem(path, number, parsed.reason);
  addCase(path, number, parsed.value, cases, ids);
  return true;
}

function readCsvCases(
  path: string,
  text: string,
  cases: EvalCase<unknown, unknown>[],
  ids: Set<string>,
): number {
  let header: string[] | undefined;
  let last = 0;
  for (const { number, fields } of csvRows(path, text)) {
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
function* csvRows(path: string, text: string): Generator<{ number: number; fields: string[] }> {
  const state: CsvState = {
    line: 1,
    rowLine: 1,
    previousCR: false,
    quoted: false,
    afterQuote: false,
    fields: [],
    cell: [],
  };
  for (const char of text) {
    const row = csvStep(state, char, path);
    if (row !== undefined) yield row;
  }
  const last = finishCsv(state, path);
  if (last !== undefined) yield last;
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
