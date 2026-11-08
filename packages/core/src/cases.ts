import { canonicalCases } from './hash.js';
import type { EvalCase, Metadata } from './types.js';
import { describeValue, errorMessage, isPlainObject } from './util.js';
import { validateCase } from './validate.js';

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

/**
 * Validates case rows from any source (a database, an API, a parser) with the rules of
 * `readCases`: the same fields, ids, metadata and JSON values. `source` names where the rows came
 * from: a file path, `tickets-api`, a table name. `lines`, when given, has the one-based line of
 * each row in that source. A problem throws a `TypeError`: `<source>:<line>: <reason>` with
 * `lines`, and `<source>: row <n>: <reason>` without them. It does not change `rows`: a case is a
 * new object, and the values inside it are shared with its row.
 */
export function casesFromRows(
  rows: unknown,
  options: { source: string; lines?: readonly number[] },
): EvalCase<unknown, unknown>[] {
  const { source, lines } = (options ?? {}) as { source?: unknown; lines?: readonly number[] };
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
  return cases;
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
      throw new TypeError(`dataset "${source}" has two cases with id "${id}"`);
    }
    // The dataset hash checks the same value and nesting limits, including non-finite doubles.
    try {
      canonicalCases({ cases: [record as unknown as EvalCase<unknown, unknown>] });
    } catch (error) {
      throw new TypeError(
        errorMessage(error).replace('dataset.cases[0]', `dataset.cases[${index}]`),
      );
    }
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
