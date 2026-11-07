import type { EvalCase } from '@trialkit/core';
import { errorMessage, isPlainObject } from '@trialkit/core/util';
import type * as TOML from 'smol-toml';
import {
  CASE_FILE_TOO_DEEP,
  casesFromDocument,
  MAX_CASE_FILE_DEPTH,
  optionalParser,
  problem,
  readCaseText,
} from './shared.js';

type TomlModule = typeof TOML;

/** Reads one TOML case file. */
export function readTomlCases(path: string): EvalCase<unknown, unknown>[] {
  const text = readCaseText('readTomlCases', path);
  const toml = optionalParser<TomlModule>('readTomlCases', 'smol-toml', 'npm i smol-toml');
  let document: TOML.TomlTable;
  try {
    document = toml.parse(text, {
      integersAsBigInt: true,
      // Keep parser nesting above the reader's limit so iterative validation owns the error.
      maxDepth: 4_096,
      useLegacyDate: true,
    });
  } catch (error) {
    const message = errorMessage(error);
    let reason = 'invalid TOML document';
    if (message.includes('integer value cannot be represented losslessly')) {
      reason = 'integer is not exactly a double';
    } else if (message.includes('excessively nested structures')) {
      reason = CASE_FILE_TOO_DEEP;
    }
    throw problem(path, tomlErrorLine(error, reason), reason);
  }
  const reason = tomlValueProblem(document, toml);
  if (reason !== undefined) throw problem(path, 1, reason);
  return casesFromDocument(document, path);
}

interface PendingTomlValue {
  parent: TOML.TomlTable | TOML.TomlValue[];
  key: string | number;
  depth: number;
}

function tomlValueProblem(value: TOML.TomlTable, toml: TomlModule): string | undefined {
  const pending: PendingTomlValue[] = [];
  enqueueTomlChildren(value, 1, pending);
  while (pending.length > 0) {
    const item = pending.pop();
    if (item === undefined) continue;
    const reason = tomlItemProblem(item, toml, pending);
    if (reason !== undefined) return reason;
  }
  return undefined;
}

function tomlItemProblem(
  item: PendingTomlValue,
  toml: TomlModule,
  pending: PendingTomlValue[],
): string | undefined {
  const value = tomlValue(item);
  if (tomlContainerTooDeep(value, item.depth)) return CASE_FILE_TOO_DEEP;
  const reason = tomlScalarProblem(item, value, toml);
  if (reason !== undefined) return reason;
  enqueueTomlChildren(value, item.depth, pending);
  return undefined;
}

function tomlValue(item: PendingTomlValue): unknown {
  return Array.isArray(item.parent)
    ? item.parent[item.key as number]
    : item.parent[item.key as string];
}

function tomlContainerTooDeep(value: unknown, depth: number): boolean {
  return depth > MAX_CASE_FILE_DEPTH && (Array.isArray(value) || isPlainObject(value));
}

function tomlScalarProblem(
  item: PendingTomlValue,
  value: unknown,
  toml: TomlModule,
): string | undefined {
  if (value instanceof toml.TomlDate) return 'TOML date and time values are not supported';
  if (typeof value === 'bigint') return tomlIntegerProblem(item, value);
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return 'TOML non-finite numbers are not supported';
  }
  return undefined;
}

function tomlIntegerProblem(item: PendingTomlValue, value: bigint): string | undefined {
  const number = Number(value);
  if (!Number.isFinite(number) || BigInt(number) !== value) {
    return 'integer is not exactly a double';
  }
  replaceTomlValue(item, number);
  return undefined;
}

function replaceTomlValue(item: PendingTomlValue, value: number): void {
  if (Array.isArray(item.parent)) {
    item.parent[item.key as number] = value;
  } else {
    item.parent[item.key as string] = value;
  }
}

function enqueueTomlChildren(value: unknown, depth: number, pending: PendingTomlValue[]): void {
  if (Array.isArray(value)) {
    enqueueTomlArray(value, depth, pending);
    return;
  }
  if (!isPlainObject(value)) return;
  enqueueTomlTable(value as TOML.TomlTable, depth, pending);
}

function enqueueTomlArray(
  value: TOML.TomlValue[],
  depth: number,
  pending: PendingTomlValue[],
): void {
  for (let index = value.length - 1; index >= 0; index--) {
    pending.push({ parent: value, key: index, depth: depth + 1 });
  }
}

function enqueueTomlTable(value: TOML.TomlTable, depth: number, pending: PendingTomlValue[]): void {
  for (const key of Object.keys(value).toReversed()) {
    pending.push({ parent: value, key, depth: depth + 1 });
  }
}

function tomlErrorLine(error: unknown, reason: string): number {
  if (reason === 'integer is not exactly a double') return 1;
  if (typeof error !== 'object' || error === null || !('line' in error)) return 1;
  return typeof error.line === 'number' && error.line > 0 ? error.line : 1;
}
