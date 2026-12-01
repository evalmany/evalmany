import { canonicalCases } from './hash.js';
import { describeValue, errorMessage } from './text.js';
import type { EvalCase } from './types.js';
import { optionNames, rejectUnknownKeys, validateCase } from './validate.js';

const OPTIONAL_CASE_FIELDS = ['expected', 'tags', 'metadata', 'skip', 'xfail'] as const;

/** The options of `casesFromRows`. */
export interface CaseRowsOptions {
  /** Where the rows came from: a file path, `tickets-api`, a table name. A non-empty string. */
  source: string;
  /** The one-based line of each row in its source. Default: none; a message names the row. */
  lines?: readonly number[] | undefined;
}

const CASE_ROWS_OPTIONS = optionNames<CaseRowsOptions>({ source: true, lines: true });

/**
 * Validates case rows from any source (a database, an API, a parser) with the rules of
 * `readCases`: the same fields, ids, metadata and JSON values. `source` names where the rows came
 * from: a file path, `tickets-api`, a table name. `lines`, when given, has the one-based line of
 * each row in that source. A problem throws a `TypeError`: `<source>:<line>: <reason>` with
 * `lines`, and `<source>: row <n>: <reason>` without them. It does not change `rows`: a case is a
 * new object, and the values inside it are shared with its row. Known row arrays preserve their
 * input and expected types; null optional expectations are absent. For unknown sources, explicit
 * `I` and `E` state the caller's trust and do not add runtime type checks.
 */
export function casesFromRows<I, E = unknown>(
  rows: readonly { id: string; input: I; expected?: E | null | undefined }[],
  options: CaseRowsOptions,
): EvalCase<I, Exclude<E, null | undefined>>[];
export function casesFromRows<I = unknown, E = unknown>(
  rows: unknown,
  options: CaseRowsOptions,
): EvalCase<I, E>[];
export function casesFromRows<I = unknown, E = unknown>(
  rows: unknown,
  options: CaseRowsOptions,
): EvalCase<I, E>[] {
  const given = options ?? {};
  rejectUnknownKeys('casesFromRows', given, CASE_ROWS_OPTIONS);
  const { source, lines } = given as { source?: unknown; lines?: readonly number[] };
  if (typeof source !== 'string' || source === '') {
    throw new TypeError(
      `casesFromRows: source must be a non-empty string, got ${describeValue(source)}`,
    );
  }
  if (!Array.isArray(rows)) throw new TypeError(`${source}: cases must be an array`);
  if (rows.length === 0) throw new TypeError(`${source}: no cases`);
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
    addCase(source, lines?.[index], value, cases, ids);
  }
  return cases as EvalCase<I, E>[];
}

/** A `TypeError` that names a line of the source. */
export function problem(source: string, line: number, reason: string): TypeError {
  return new TypeError(`${source}:${line}: ${reason}`);
}

/**
 * Validates one row and adds it to `cases`. A problem names `line`, the row's line in its source,
 * or the number of the row when it has no line.
 */
export function addCase(
  source: string,
  line: number | undefined,
  value: unknown,
  cases: EvalCase<unknown, unknown>[],
  ids: Set<string>,
): void {
  const index = cases.length;
  try {
    validateCase(index, value);
    const record = value as Record<string, unknown>;
    if (!Object.hasOwn(record, 'input')) {
      throw new TypeError(`dataset.cases[${index}].input is required`);
    }
    const { id } = record as { id: string };
    if (ids.has(id)) {
      throw new TypeError(`dataset "${source}" has two cases with id "${id}"`);
    }
    // The dataset hash checks the same value and nesting limits, including non-finite doubles.
    canonicalCases({ cases: [record as unknown as EvalCase<unknown, unknown>] }, index);
    // The case is a copy: the row that the caller gave keeps its `null` fields.
    const evalCase = { ...record };
    for (const key of OPTIONAL_CASE_FIELDS) {
      if (evalCase[key] === null) delete evalCase[key];
    }
    ids.add(id);
    cases.push(evalCase as unknown as EvalCase<unknown, unknown>);
  } catch (error) {
    if (line === undefined) {
      throw new TypeError(`${source}: row ${index + 1}: ${errorMessage(error)}`);
    }
    throw problem(source, line, errorMessage(error));
  }
}
