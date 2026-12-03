import type { EvalCase, Scorer, ScoreValue } from '@trialkit/core';
import { optionNames, plainJsonContainerKind, rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue, errorMessage, misuseError } from '@trialkit/core/util';
import {
  assertUnit,
  expectedFrom,
  isArrayLength,
  meetsSimilarityThreshold,
  pickOutput,
  similarityHeading,
  sumSimilarities,
} from './common.js';
import { editPoints, editSimilarity, levenshtein, MAX_EDIT_WORK } from './edit-distance.js';
import { relativeSimilarity } from './numeric.js';

export interface JsonSimilarityOptions<O = unknown, E = unknown, X = unknown> {
  /** Default: `json-similarity`. */
  name?: string | undefined;
  /** Minimum similarity to pass. Default: 0.8. */
  threshold?: number | undefined;
  /** Default: the task output itself. */
  output?: ((output: O) => unknown) | undefined;
  /** Default: the case reference. A literal JSON value or a picker overrides it. */
  expected?: X | ((expected: E) => X | undefined) | undefined;
}

const OPTIONS = optionNames<JsonSimilarityOptions>({
  name: true,
  threshold: true,
  output: true,
  expected: true,
});
const MAX_DEPTH = 64;
const MAX_NODES = 10_000;
const MAX_TEXT = 100_000;
const MAX_KEY = 10_000;
const SHOWN = 5;
const MAX_PATH = 80;

type Text = { text: string; points: string[] };
type Json = null | boolean | number | Text | Json[] | Map<string, Json>;
type Slot = { target: Json[]; key: number } | { target: Map<string, Json>; key: string };
type Read = Slot & { raw: unknown; depth: number };

/** Partial credit for matching plain JSON content, not for schema validation. */
export function jsonSimilarity<O = unknown, E = unknown, X = unknown>(
  options: JsonSimilarityOptions<O, E, X> = {},
): Scorer<unknown, O, E> {
  rejectUnknownKeys('jsonSimilarity', options, OPTIONS);
  const { name = 'json-similarity', threshold = 0.8, output, expected } = options;
  if (typeof name !== 'string' || name.length === 0) {
    throw new TypeError(
      `jsonSimilarity: name must be a non-empty string, got ${describeValue(name)}`,
    );
  }
  assertUnit(name, 'threshold', threshold);
  if (output !== undefined && typeof output !== 'function') {
    throw new TypeError(`${name}: output must be a function, got ${describeValue(output)}`);
  }
  const wanted = jsonReference(name, expected);
  return {
    name,
    version: '1',
    score({ evalCase, output: raw }) {
      const want = wanted(evalCase);
      const actual = snapshot(name, 'output', pickOutput(raw, output));
      return compare(name, actual, want, threshold);
    },
  };
}

function jsonReference(name: string, expected: unknown): (evalCase: EvalCase<unknown>) => Json {
  if (expected !== undefined && typeof expected !== 'function') {
    const fixed = snapshot(name, 'expected', expected);
    return () => fixed;
  }
  const select = expectedFrom(name, expected, (value) => value);
  return (evalCase) => snapshot(name, 'expected', select(evalCase));
}

function dataMember(name: string, side: string, source: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(source, key);
  if (!(property?.enumerable && 'value' in property)) {
    throw misuseError(
      `${name}: ${side} array slot or object member must be a present, enumerable JSON data property`,
    );
  }
  return property.value;
}

function snapshot(name: string, side: string, input: unknown): Json {
  const root: Json[] = [];
  const pending: Read[] = [{ raw: input, target: root, key: 0, depth: 0 }];
  let nodes = 1;
  let text = 0;

  function countNodes(children: number): void {
    nodes += children;
    if (nodes > MAX_NODES)
      throw misuseError(`${name}: ${side} may have at most ${MAX_NODES} nodes`);
  }

  function countText(units: number): void {
    text += units;
    if (text > MAX_TEXT)
      throw misuseError(
        `${name}: ${side} may have at most ${MAX_TEXT} UTF-16 code units of text and keys`,
      );
  }

  function readArray(raw: object, depth: number): Json[] {
    const length: unknown = Object.getOwnPropertyDescriptor(raw, 'length')?.value;
    if (!isArrayLength(length)) {
      throw misuseError(`${name}: ${side} array has an invalid length`);
    }
    countNodes(length);
    if (Reflect.ownKeys(raw).length !== length + 1) {
      throw misuseError(`${name}: ${side} array must contain only dense JSON data slots`);
    }
    const target: Json[] = new Array(length);
    for (let key = length - 1; key >= 0; key--) {
      pending.push({ raw: dataMember(name, side, raw, key), depth, target, key });
    }
    return target;
  }

  function readObject(raw: object, depth: number): Map<string, Json> {
    const keys = Reflect.ownKeys(raw);
    countNodes(keys.length);
    for (const key of keys) {
      if (typeof key !== 'string') {
        throw misuseError(`${name}: ${side} JSON object keys must be strings`);
      }
      if (key === 'toJSON') {
        throw misuseError(`${name}: ${side} JSON object must not have a toJSON property`);
      }
      if (key.length > MAX_KEY || !key.isWellFormed()) {
        throw misuseError(
          `${name}: ${side} key must be valid Unicode with at most ${MAX_KEY} UTF-16 code units`,
        );
      }
      countText(key.length);
    }
    keys.sort();
    const target = new Map<string, Json>();
    for (let i = keys.length - 1; i >= 0; i--) {
      const key = keys[i] as string;
      pending.push({ raw: dataMember(name, side, raw, key), depth, target, key });
    }
    return target;
  }

  function read(raw: unknown, depth: number): Json {
    if (
      raw === null ||
      typeof raw === 'boolean' ||
      (typeof raw === 'number' && Number.isFinite(raw))
    ) {
      return raw;
    }
    if (typeof raw === 'string') {
      let points: string[];
      try {
        points = editPoints(name, side, raw);
      } catch (error) {
        // Only string validation can fail here; no caller object is inspected.
        throw misuseError(errorMessage(error), { cause: error });
      }
      countText(raw.length);
      return { text: raw, points };
    }
    const kind = plainJsonContainerKind(raw);
    if (kind === undefined) {
      throw misuseError(`${name}: ${side} must be plain JSON data`);
    }
    if (depth >= MAX_DEPTH) {
      throw misuseError(
        `${name}: ${side} may have at most ${MAX_DEPTH} container levels and must not be cyclic`,
      );
    }
    return kind === 'array'
      ? readArray(raw as object, depth + 1)
      : readObject(raw as object, depth + 1);
  }

  while (pending.length) {
    const slot = pending.pop() as Read;
    const value = read(slot.raw, slot.depth);
    if (typeof slot.key === 'number') (slot.target as Json[])[slot.key] = value;
    else (slot.target as Map<string, Json>).set(slot.key, value);
  }
  return root[0] ?? null;
}

type Path = { parent: Path | undefined; key: string | number };
type Visit = { actual: Json | undefined; want: Json | undefined; path: Path | undefined };
type Finding = { path: Path | undefined; value: number };

function pathText(path: Path | undefined): string {
  const segments: (string | number)[] = [];
  for (let segment = path; segment; segment = segment.parent) segments.push(segment.key);
  let text = '$';
  let length = 1;
  for (let i = segments.length - 1; i >= 0; i--) {
    if (!appendPath(String(segments[i]))) return `${text}…`;
  }
  return text;

  function appendPath(segment: string): boolean {
    if (length === MAX_PATH) return false;
    text += '/';
    length++;
    for (const point of segment) {
      const escaped = escapePointerPoint(point);
      const width = point === escaped ? 1 : 2;
      if (length + width > MAX_PATH) return false;
      length += width;
      text += escaped;
    }
    return true;
  }
}

function escapePointerPoint(point: string): string {
  if (point === '~') return '~0';
  if (point === '/') return '~1';
  return point;
}

function schedule(pending: (Visit | number)[], visit: Visit): boolean {
  const { actual, want, path } = visit;
  if (Array.isArray(actual) && Array.isArray(want)) {
    const length = Math.max(actual.length, want.length);
    pending.push(length);
    for (let key = length - 1; key >= 0; key--) {
      pending.push({ actual: actual[key], want: want[key], path: { parent: path, key } });
    }
    return true;
  }
  if (actual instanceof Map && want instanceof Map) {
    const keys = new Set(actual.keys());
    for (const key of want.keys()) keys.add(key);
    const ordered = Array.from(keys).sort();
    pending.push(ordered.length);
    for (let i = ordered.length - 1; i >= 0; i--) {
      const key = ordered[i] as string;
      pending.push({ actual: actual.get(key), want: want.get(key), path: { parent: path, key } });
    }
    return true;
  }
  return false;
}

function isText(value: Json | undefined): value is Text {
  return typeof value === 'object' && value !== null && Object.hasOwn(value, 'points');
}

function compare(name: string, actual: Json, want: Json, threshold: number): ScoreValue {
  const pending: (Visit | number)[] = [{ actual, want, path: undefined }];
  const values: number[] = [];
  const worst: Finding[] = [];
  let cells = 0;
  function atom(a: Json | undefined, b: Json | undefined): number {
    if (a === b) return 1;
    if (typeof a === 'number' && typeof b === 'number')
      return relativeSimilarity(a, b, Math.abs(a - b));
    if (!(isText(a) && isText(b))) return 0;
    const equal = a.text === b.text;
    cells += equal ? 1 : Math.max(1, a.points.length) * Math.max(1, b.points.length);
    if (cells > MAX_EDIT_WORK)
      throw misuseError(
        `${name}: string similarity exceeds ${MAX_EDIT_WORK} edit cells; shorten the strings`,
      );
    if (equal) return 1;
    return editSimilarity(
      levenshtein(a.points, b.points),
      Math.max(a.points.length, b.points.length),
    );
  }
  while (pending.length) {
    const item = pending.pop() as Visit | number;
    if (typeof item === 'number') {
      collapse(values, item);
    } else if (!schedule(pending, item)) {
      const value = atom(item.actual, item.want);
      values.push(value);
      if (value < 1) recordFinding(worst, item.path, value);
    }
  }
  const value = values[0] ?? 1;
  const pass = meetsSimilarityThreshold(value, threshold);
  const details = worst.length
    ? worst
        .map((finding) => `${describeValue(pathText(finding.path))} = ${finding.value}`)
        .join(', ')
    : 'none';
  return {
    value,
    pass,
    reason: `${similarityHeading(value, threshold, pass)}; lowest paths: ${details}`,
  };
}

function collapse(values: number[], count: number): void {
  const start = values.length - count;
  const sum = sumSimilarities(values, start);
  values.length = start;
  values.push(count ? sum / count : 1);
}

function recordFinding(worst: Finding[], path: Path | undefined, value: number): void {
  const earlier = worst.findIndex((other) => value < other.value);
  if (earlier === -1) {
    if (worst.length < SHOWN) worst.push({ path, value });
  } else {
    worst.splice(earlier, 0, { path, value });
    if (worst.length > SHOWN) worst.pop();
  }
}
