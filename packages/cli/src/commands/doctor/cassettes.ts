import { type Dirent, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { errorMessage } from '@trialkit/core/util';
import type * as ReplayApi from '@trialkit/replay/node';
import { UsageError } from '../args.js';
import { type Check, count, listed, passed, problem } from './check.js';

/** Loads the optional peer when a command needs it, so the other commands do not. */
async function replayApi(): Promise<typeof ReplayApi> {
  try {
    return await import('@trialkit/replay/node');
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND' &&
      /Cannot find (?:package|module) ['"]@trialkit\/replay(?:\/node)?['"]/.test(
        errorMessage(error),
      )
    ) {
      throw new UsageError(
        'doctor --cassettes needs @trialkit/replay; install it with npm i @trialkit/replay',
      );
    }
    throw error;
  }
}

/** Whether the path is a regular file after following links; a cyclic or unreadable entry is not. */
function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The `*.json` files under a folder, at any depth. Only a regular file, after following links, is
 * read. Any other entry (a pipe, a device, a link to a folder) is skipped without being opened. A
 * folder that cannot be read is a problem, not an empty folder.
 */
function jsonFiles(folder: string) {
  const files: string[] = [];
  const skipped: string[] = [];
  const unreadable: string[] = [];
  const pending = [folder];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      unreadable.push(`${dir}: cannot read the folder (${errorMessage(error)})`);
      continue;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.name.endsWith('.json')) (isRegularFile(path) ? files : skipped).push(path);
    }
  }
  return { files: files.sort(), skipped: skipped.sort(), unreadable: unreadable.sort() };
}

/** Every `*.json` file under the folder, at any depth, reads as a cassette. */
export async function checkCassettes(folder: string): Promise<Check> {
  const { readCassette } = await replayApi();
  const { files, skipped, unreadable } = jsonFiles(folder);
  const failures = [...unreadable];
  for (const file of files) {
    try {
      readCassette(file);
    } catch (error) {
      failures.push(errorMessage(error).split('\n')[0] ?? file);
    }
  }
  if (failures.length > 0)
    return problem(
      'fail',
      'cassettes',
      listed(failures),
      'record the cassettes above again, or delete them; make each folder readable',
    );
  if (skipped.length > 0)
    return problem(
      'warn',
      'cassettes',
      `${count(files.length, 'cassette')} read; skipped, not a regular file: ${listed(skipped)}`,
      'delete the entries above, or replace them with cassette files',
    );
  if (files.length === 0)
    return problem(
      'warn',
      'cassettes',
      `no .json file under ${folder}`,
      'check the --cassettes folder, or record a cassette',
    );
  return passed('cassettes', `${count(files.length, 'cassette')} read`);
}
