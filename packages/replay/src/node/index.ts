// The part of the package that needs Node.js: cassette files. It is a separate entry
// (`@trialkit/replay/node`) so that the root entry runs in every runtime.
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { optionNames } from '@trialkit/core/internal';
import { describeValue, errorMessage, isPlainObject, misuseError } from '@trialkit/core/util';
import {
  type Cassette,
  checkCassetteFields,
  validateCassetteData,
  validateOriginalBodies,
} from '../cassette.js';
import { jsonSnapshot, normalizeNumbers, sameJson, stringifyJson } from '../json.js';
import {
  checkFunction,
  checkHint,
  headerNames,
  optionsObject,
  redactedNames,
  redactedPaths,
} from '../options.js';
import { createRecordingFetch } from '../recording.js';
import { createReplayFetch, type ReplayOptions } from '../replay.js';

const RECORDING_ADVICE = 'Use "auto" to add missing replies or "record" to refresh them.';

/** Options of `cassetteFetch`: the `ReplayOptions` plus where the cassette lives. */
export interface CassetteFetchOptions extends ReplayOptions {
  /**
   * Required. `replay` serves saved replies only. `auto` adds missing replies. `record` calls
   * upstream every time and refreshes replies. Both save on close. `live` ignores the file.
   */
  mode: 'replay' | 'auto' | 'record' | 'live';
  /** Required. Path to a version-1 cassette file. */
  path: string;
  /** Upstream used for live calls. Default: globalThis.fetch. */
  fetch?: typeof globalThis.fetch | undefined;
}

const SETUP_OPTIONS = optionNames<CassetteFetchOptions>({
  mode: true,
  path: true,
  fetch: true,
  matchHeaders: true,
  redactQuery: true,
  redactBody: true,
  hint: true,
});

/** Set up a file-backed fetch. Read the last reply before closing a recorder. */
export function cassetteFetch(
  options: CassetteFetchOptions,
): typeof globalThis.fetch & { close(): Promise<void> } {
  const who = 'cassetteFetch';
  const setup = optionsObject(options, who, SETUP_OPTIONS) as Partial<CassetteFetchOptions>;
  const {
    mode,
    fetch: upstream = globalThis.fetch,
    matchHeaders,
    redactQuery,
    redactBody,
    hint,
  } = setup;
  if (mode !== 'replay' && mode !== 'auto' && mode !== 'record' && mode !== 'live') {
    throw misuseError(
      `${who}: mode must be "replay", "auto", "record", or "live", got ${describeValue(mode)}`,
    );
  }
  checkFunction(upstream, 'fetch', who);
  const advice = checkHint(hint, who);
  if (mode === 'live') {
    headerNames(matchHeaders, who);
    redactedNames(redactQuery, who);
    redactedPaths(redactBody, who);
    const forward: typeof globalThis.fetch = (input, init) =>
      init === undefined ? upstream(input) : upstream(input, init);
    return Object.assign(forward, { async close() {} });
  }
  const target = cassettePath(setup.path, who);
  const cassette = loadCassette(target, mode, advice);
  if (mode === 'replay') {
    const replay = createReplayFetch(
      cassette,
      { matchHeaders, redactQuery, redactBody, hint },
      who,
      RECORDING_ADVICE,
    );
    return Object.assign(replay, { async close() {} });
  }
  const recording = { matchHeaders, redactQuery, redactBody, mode };
  return createRecordingFetch(upstream, cassette, recording, () => writeCassette(target, cassette));
}

function loadCassette(
  path: string,
  mode: 'replay' | 'record' | 'auto',
  hint: string | undefined,
): Cassette {
  try {
    return readCassette(path);
  } catch (error) {
    if (!(error instanceof Error && isMissingFile(error.cause))) throw error;
    if (mode !== 'replay') return [];
    const message = `cassetteFetch: ${path} does not exist. ${RECORDING_ADVICE}`;
    throw misuseError(hint === undefined ? message : `${message} ${hint}`, { cause: error });
  }
}

function cassettePath(path: unknown, who: string): string {
  checkPath(path, who);
  const name = basename(path);
  if (
    name === '.' ||
    name === '..' ||
    path.endsWith(sep) ||
    (sep === '\\' && path.endsWith('/')) ||
    statSync(path, { throwIfNoEntry: false })?.isDirectory()
  ) {
    throw misuseError(
      `${who}: path must name a file, got ${describeValue(path)}. Pass a cassette file path.`,
    );
  }
  let parent = dirname(path);
  const parts = [name];
  for (;;) {
    try {
      return join(realpathSync.native(parent), ...parts.reverse());
    } catch (error) {
      const ancestor = dirname(parent);
      if (!isMissingFile(error) || ancestor === parent) throw error;
      parts.push(basename(parent));
      parent = ancestor;
    }
  }
}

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
    if (isMissingFile(error)) throw new Error(`${who}: ${path} does not exist`, { cause: error });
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
 * Writes are synchronous on one JavaScript thread. Assign one writer per destination across
 * worker threads and processes. Await the recorder's `close()` before using the file.
 */
export function writeCassette(path: string, cassette: Cassette): void {
  const who = 'writeCassette';
  checkPath(path, who);
  const checked = checkCassetteFields(cassette, who);
  const envelope = { version: 1, entries: checked };
  const expected = jsonSnapshot(envelope) as typeof envelope;
  validateOriginalBodies(expected.entries, who);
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
  return validateCassetteData(entries, who);
}

function isMissingFile(error: unknown): boolean {
  // Also an error from another realm, where `instanceof Error` is false.
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function checkPath(path: unknown, who: string): asserts path is string {
  if (typeof path !== 'string' || path === '') {
    throw misuseError(
      `${who}: path must be a non-empty string, got ${describeValue(path)}; pass a non-empty file path`,
    );
  }
}
