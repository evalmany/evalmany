// The part of the package that needs Node.js: cassette files. It is a separate entry
// (`@trialkit/replay/node`) so that the root entry runs in every runtime.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { describeValue, errorMessage } from '@trialkit/core/util';
import { type Cassette, indexCassette } from '../cassette.js';

/**
 * Reads a cassette from a JSON file, and checks it. It throws when the file does not exist, when it
 * is not valid JSON, and when the JSON is not a cassette; the message names the file.
 */
export function loadCassette(path: string): Cassette {
  const who = 'loadCassette';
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
  indexCassette(cassette, `${who}: ${path}`);
  return cassette as Cassette;
}

/**
 * Writes a cassette to a JSON file: two spaces of indent and a line feed at the end, so that a
 * file in a repository gives clear diffs. It makes the missing folders, and replaces the file. It
 * checks the cassette first, so it never writes a file that `loadCassette` refuses.
 *
 * It is synchronous, so that two responses that arrive together never write the file at the same
 * time, and so that a recording is on disk before `recordingFetch` gives its response to the app.
 */
export function saveCassette(path: string, cassette: Cassette): void {
  const who = 'saveCassette';
  checkPath(path, who);
  indexCassette(cassette, who);
  const text = `${JSON.stringify(cassette, null, 2)}\n`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function checkPath(path: unknown, who: string): void {
  if (typeof path !== 'string' || path === '') {
    throw new TypeError(`${who}: path must be a non-empty string, got ${describeValue(path)}`);
  }
}
