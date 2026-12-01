// The part of the package that needs Node.js: cassette files. It is a separate entry
// (`@trialkit/replay/node`) so that the root entry runs in every runtime.
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { describeValue, errorMessage, isPlainObject, misuseError } from '@trialkit/core/util';
import {
  type Cassette,
  checkCassetteFields,
  indexCassetteData,
  indexCheckedCassette,
} from '../cassette.js';
import { jsonSnapshot, normalizeNumbers, sameJson, stringifyJson } from '../json.js';

/**
 * Reads a cassette from a JSON file, and checks it. It throws when the file does not exist, when it
 * is not valid JSON, and when the JSON is not a cassette; the message names the file.
 */
export function readCassette(path: string): Cassette {
  const who = 'readCassette';
  checkPath(path, who);
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    // Also an error from another realm, where `instanceof Error` is false.
    const missing =
      typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
    if (missing) throw new Error(`${who}: ${path} does not exist`, { cause: error });
    throw error;
  }
  let parsed: unknown;
  try {
    // An editor on Windows can put a byte order mark at the start of a JSON file.
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    throw new Error(`${who}: ${path} is not valid JSON: ${errorMessage(error)}`, { cause: error });
  }
  const cassette = cassetteFrom(parsed, `${who}: ${path}`);
  normalizeNumbers(cassette);
  return cassette;
}

/**
 * Writes a cassette to a JSON file: two spaces of indent and a line feed at the end, so that a
 * file in a repository gives clear diffs. It makes the missing folders, then atomically replaces
 * the file. Validation or a failed write leaves the previous cassette intact.
 *
 * It is synchronous, so that two responses that arrive together never write the file at the same
 * time, and so that a recording is on disk before `recordingFetch` gives its response to the app.
 */
export function writeCassette(path: string, cassette: Cassette): void {
  const who = 'writeCassette';
  checkPath(path, who);
  const checked = checkCassetteFields(cassette, who);
  const envelope = { version: 1, entries: checked };
  const expected = jsonSnapshot(envelope) as typeof envelope;
  indexCheckedCassette(expected.entries, who);
  const text = `${stringifyJson(envelope, true)}\n`;
  const parsed: unknown = JSON.parse(text);
  cassetteFrom(parsed, who);
  if (!(sameJson(expected, parsed) && sameJson(expected, envelope))) {
    throw misuseError(
      `${who}: serialization changed cassette data; remove serialization hooks and use parsed JSON values before writing`,
    );
  }
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = openSync(temporary, 'wx');
  try {
    try {
      writeFileSync(file, text);
    } finally {
      closeSync(file);
    }
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch (cleanup) {
      if (
        !(
          typeof cleanup === 'object' &&
          cleanup !== null &&
          'code' in cleanup &&
          cleanup.code === 'ENOENT'
        )
      ) {
        throw new Error(
          `writeCassette: cannot remove temporary cassette ${temporary}: ${errorMessage(cleanup)}`,
          { cause: error },
        );
      }
    }
    throw error;
  }
}

/** Apply the same envelope and entry checks to file reads and exact serialized output. */
function cassetteFrom(parsed: unknown, who: string): Cassette {
  const version = isPlainObject(parsed) ? parsed['version'] : undefined;
  if (version !== 1) {
    throw misuseError(
      `${who}: unsupported cassette version ${describeValue(version)}; use a version-1 cassette or record it again`,
    );
  }
  const { entries } = parsed as Record<string, unknown>;
  indexCassetteData(entries, who);
  return entries as Cassette;
}

function checkPath(path: unknown, who: string): void {
  if (typeof path !== 'string' || path === '') {
    throw misuseError(
      `${who}: path must be a non-empty string, got ${describeValue(path)}; pass a non-empty file path`,
    );
  }
}
