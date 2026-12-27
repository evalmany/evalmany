// The protocol between the studio server and the child process that runs the user's studio file.
// The language-neutral contract is spec/schemas/studio-protocol.schema.json; this file is its
// TypeScript form.

import { isAbsolute } from 'node:path';
import type { EvalmanyEvent } from '@evalmany/core';
import { describeValue, isPlainObject } from '@evalmany/core/util';

const PROTOCOL_VERSION = 1;

/** A JSON object: a config, or a case row as `casesFromRows` accepts it. */
export type JsonObject = Record<string, unknown>;

/** The first line on the child's stdin. */
export type StudioRequest =
  | { protocol: 1; action: 'load' }
  | {
      protocol: 1;
      action: 'run';
      /** The draft config. */
      config: JsonObject;
      /** The selected case rows, as shown on the page (edited or not). */
      cases: JsonObject[];
      /** All draft rows, so a test file can declare unselected cases and checks. */
      allCases?: JsonObject[];
      /** Observed first-input identity for read-only discovered rows; null means no task input. */
      inputHashes?: Record<string, string | null>;
      /** Replaces the definition's `trials`. */
      trials: number;
      /** Non-empty folder path for the run's JSON Lines file. */
      dir: string;
      /** The supervisor-owned temporary folder for a test-file draft. */
      tempDir: string;
      /** Discover or select cases declared by a test file with no case source. */
      casesFromRun?: true;
    }
  | { protocol: 1; action: 'save'; target: 'config'; next: JsonObject; loaded: JsonObject }
  | { protocol: 1; action: 'save'; target: 'cases'; next: JsonObject[]; loaded: JsonObject[] };

/** What `load` returns. */
export interface LoadValue {
  evalName: string;
  config: JsonObject;
  /** Resolved saved-side run labels; absent identity cannot authorize reuse. */
  labels?: Record<string, string>;
  /** From `cases.load` when the studio file has `cases`, else the definition's own dataset. */
  cases: JsonObject[];
  /** True when the studio file has `cases.save`. */
  casesEditable: boolean;
  /** Null until the first run of a test file. */
  policy: { trials: number; verdict: unknown; earlyStop: boolean; errorRetries: number } | null;
  /** Cases come from the last test run rather than a case source. */
  casesFromRun?: boolean;
  /** Scorer identities used to check whether a saved run is reusable. */
  scorers: { name: string; version: string }[];
}

/** What `run` returns after `RunCompleted`. */
export interface RunValue {
  runId: string;
  /** The JSON Lines file of the run. */
  file: string;
  /** Read-only cases discovered in a test file without a case source. */
  cases?: JsonObject[];
  inputHashes?: Record<string, string | null>;
}

export type ResultValue = LoadValue | RunValue | { saved: true };

/** One stdout line of the child. */
export type ChildLine =
  | { type: 'timeout'; ms: number }
  | { type: 'event'; event: EvalmanyEvent }
  | { type: 'result'; ok: true; value: ResultValue }
  | { type: 'result'; ok: false; error: { name: string; message: string } };

/** Parses the first line of stdin. Case contents are validated separately by `casesFromRows`. */
export function parseRequest(line: string): StudioRequest {
  let value: unknown;
  try {
    value = JSON.parse(line) as unknown;
  } catch {
    throw new TypeError('request must be valid JSON');
  }
  if (!isPlainObject(value)) {
    throw new TypeError(`request must be an object, got ${describeValue(value)}`);
  }
  const { protocol, action } = value;
  if (protocol !== PROTOCOL_VERSION) {
    throw new TypeError(`request.protocol must be 1, got ${describeValue(protocol)}`);
  }
  if (action === 'load') {
    rejectFields(value, ['protocol', 'action']);
    return { protocol: PROTOCOL_VERSION, action };
  }
  if (action === 'run') return parseRun(value);
  if (action === 'save') return parseSave(value);
  throw new TypeError(
    `request.action must be "load", "run" or "save", got ${describeValue(action)}`,
  );
}

function parseRun(value: JsonObject): Extract<StudioRequest, { action: 'run' }> {
  rejectFields(value, [
    'protocol',
    'action',
    'config',
    'cases',
    'allCases',
    'trials',
    'dir',
    'tempDir',
    'casesFromRun',
    'inputHashes',
  ]);
  const config = objectField(value, 'config');
  const cases = rowsField(value, 'cases');
  const allCases = value['allCases'] === undefined ? undefined : rowsField(value, 'allCases');
  const { trials, dir, tempDir, casesFromRun } = value;
  if (typeof trials !== 'number' || !Number.isInteger(trials) || trials < 1) {
    throw new TypeError(`request.trials must be an integer >= 1, got ${describeValue(trials)}`);
  }
  if (typeof dir !== 'string' || dir === '') {
    throw new TypeError(`request.dir must be a non-empty string, got ${describeValue(dir)}`);
  }
  if (casesFromRun !== undefined && casesFromRun !== true) {
    throw new TypeError(`request.casesFromRun must be true, got ${describeValue(casesFromRun)}`);
  }
  if (value['inputHashes'] !== undefined && casesFromRun !== true) {
    throw new TypeError(
      'request.inputHashes requires casesFromRun: true; omit it for editable rows',
    );
  }
  if (typeof tempDir !== 'string' || tempDir === '') {
    throw new TypeError(
      `request.tempDir must be a non-empty string, got ${describeValue(tempDir)}`,
    );
  }
  if (!isAbsolute(tempDir)) {
    throw new TypeError(`request.tempDir must be an absolute path, got ${describeValue(tempDir)}`);
  }
  return {
    protocol: PROTOCOL_VERSION,
    action: 'run',
    config,
    cases,
    ...(allCases !== undefined && { allCases }),
    ...(value['inputHashes'] !== undefined && {
      inputHashes: inputHashesValue(value['inputHashes'], 'request.inputHashes'),
    }),
    trials,
    dir,
    tempDir,
    ...(casesFromRun === true && { casesFromRun: true }),
  };
}

/** Validates read-only first-input identities shared by requests and results. */
export function inputHashesValue(
  value: unknown,
  name = 'inputHashes',
): Record<string, string | null> {
  if (
    !isPlainObject(value) ||
    Object.entries(value).some(
      ([id, hash]) =>
        id.length === 0 ||
        (hash !== null && (typeof hash !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(hash))),
    )
  ) {
    throw new TypeError(
      `${name} must map non-empty case ids to sha256 hashes or null, got ${describeValue(value)}; rediscover the test-file cases`,
    );
  }
  return value as Record<string, string | null>;
}

function parseSave(value: JsonObject): Extract<StudioRequest, { action: 'save' }> {
  rejectFields(value, ['protocol', 'action', 'target', 'next', 'loaded']);
  const { target } = value;
  if (target === 'config') {
    return {
      protocol: PROTOCOL_VERSION,
      action: 'save',
      target,
      next: objectField(value, 'next'),
      loaded: objectField(value, 'loaded'),
    };
  }
  if (target === 'cases') {
    return {
      protocol: PROTOCOL_VERSION,
      action: 'save',
      target,
      next: rowsField(value, 'next'),
      loaded: rowsField(value, 'loaded'),
    };
  }
  throw new TypeError(`request.target must be "config" or "cases", got ${describeValue(target)}`);
}

function rejectFields(value: JsonObject, allowed: readonly string[]): void {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    throw new TypeError(`request: unknown field ${describeValue(unknown)}`);
  }
}

function objectField(value: JsonObject, field: string): JsonObject {
  const member = value[field];
  if (!isPlainObject(member)) {
    throw new TypeError(`request.${field} must be an object, got ${describeValue(member)}`);
  }
  return member;
}

function rowsField(value: JsonObject, field: string): JsonObject[] {
  const member = value[field];
  if (!(Array.isArray(member) && member.every(isPlainObject))) {
    throw new TypeError(
      `request.${field} must be an array of objects, got ${describeValue(member)}`,
    );
  }
  return member as JsonObject[];
}
