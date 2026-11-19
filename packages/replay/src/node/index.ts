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
import { describeValue, errorMessage, isPlainObject } from '@trialkit/core/util';
import { type Cassette, indexCassette } from '../cassette.js';

/**
 * Reads a cassette from a JSON file, and checks it. It throws when the file does not exist, when it
 * is not valid JSON, and when the JSON is not a cassette; the message names the file.
 */
export function readCassette(path: string): Cassette {
  const who = 'readCassette';
  checkPath(path, who);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    // Also an error from another realm, where `instanceof Error` is false.
    const missing =
      typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
    if (missing) throw new Error(`${who}: ${path} does not exist`, { cause: error });
    throw error;
  }
  let cassette: unknown;
  try {
    // An editor on Windows can put a byte order mark at the start of a JSON file.
    cassette = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`${who}: ${path} is not valid JSON: ${errorMessage(error)}`, { cause: error });
  }
  if (
    isPlainObject(cassette) &&
    (Object.hasOwn(cassette, 'version') || Object.hasOwn(cassette, 'entries'))
  ) {
    const { version, entries } = cassette;
    if (version !== 1) {
      throw new TypeError(
        `${who}: ${path}: unsupported cassette version ${describeValue(version)}`,
      );
    }
    cassette = entries;
  }
  indexCassette(cassette, `${who}: ${path}`);
  return cassette as Cassette;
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
  indexCassette(cassette, who);
  const text = `${JSON.stringify({ version: 1, entries: cassette }, null, 2)}\n`;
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

function checkPath(path: unknown, who: string): void {
  if (typeof path !== 'string' || path === '') {
    throw new TypeError(`${who}: path must be a non-empty string, got ${describeValue(path)}`);
  }
}
