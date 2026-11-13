// The product database. A JSON file (`db.json`) stands in for it, with two tables: `configs`, one row
// for each named config, and `tickets`, the cases of the eval. The app reads its config here, so a
// person can change what the app does without a deploy. Only this module knows how the rows are
// stored.
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { casesFromRows } from '@trialkit/core';

/** The row that the app uses. */
export const PRODUCTION = 'production';

/** The row that someone wants to ship. The studio edits it, and no other row. */
export const CANDIDATE = 'candidate';

/** What a model call needs, and nothing that the code decides. */
export type Config = {
  model: string;
  /** How much the model thinks before it answers: the `reasoning_effort` of the request. */
  effort: 'low' | 'medium' | 'high';
  systemPrompt: string;
  /** The first user message. `{{ticket}}` stands for the text of the ticket. */
  firstPrompt: string;
  /** The JSON Schema of the reply. */
  responseSchema: Record<string, unknown>;
};

/** The table `tickets`. Its rows have the fields of an eval case. Each write raises the revision. */
type Table = { revision: number; rows: unknown[] };

type Tables = { configs: Record<string, Config>; tickets: Table };

/** The file of the database. `DB_FILE` names another copy, as a connection string would. */
function file(): string {
  const { DB_FILE } = process.env;
  return DB_FILE ?? fileURLToPath(new URL('../db.json', import.meta.url));
}

/** Both tables. It reads the file on each call, as a query would. */
function readTables(): Tables {
  return JSON.parse(readFileSync(file(), 'utf8'));
}

/**
 * Replaces the file in one step: the text goes to a temporary file in the same folder, and a rename
 * puts it over `db.json`. A crash or a full disk leaves the old database, never half of the new one.
 */
function writeTables(tables: Tables): void {
  const path = file();
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(tables, null, 2)}\n`);
    replace(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * Renames `from` over `to`. On Windows a rename fails with EPERM or EBUSY for a moment while another
 * process (a reader, an antivirus scan) has the file open, so it tries again a few times.
 */
function replace(from: string, to: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const { code } = error as { code?: unknown };
      if (attempt === 10 || (code !== 'EPERM' && code !== 'EBUSY')) throw error;
      // A short synchronous wait: the writers of this module are synchronous.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * attempt);
    }
  }
}

/** The config of the row `name`. */
export function readConfig(name: string): Config {
  const { configs } = readTables();
  const row = Object.hasOwn(configs, name) ? configs[name] : undefined;
  if (!row) {
    throw new Error(
      `The database has no config "${name}". Its rows: ${Object.keys(configs).join(', ')}.`,
    );
  }
  return row;
}

/**
 * Replaces the row `candidate` with `next`, if it still holds `expect`, the value that the writer
 * read. A row that someone changed in between is not overwritten. The read, the check and the write
 * are one synchronous step: nothing else in this process runs between them. No function here writes
 * `production`: a promotion is a deploy step.
 */
export function writeCandidate(next: Config, { expect }: { expect: Config }): void {
  const tables = readTables();
  if (!isDeepStrictEqual(tables.configs[CANDIDATE], expect)) {
    throw new Error(
      `The row "${CANDIDATE}" changed since it was loaded, so nothing was saved. Review the reloaded row and diff before saving again.`,
    );
  }
  writeTables({ ...tables, configs: { ...tables.configs, [CANDIDATE]: next } });
}

/** The table `tickets`, as `select id, input, expected, tags from tickets` would return it. */
export async function queryTickets(): Promise<Table> {
  return readTables().tickets;
}

/**
 * Replaces the rows of the table `tickets` with `next`, if the table still holds `expect`, and
 * raises the revision, so that a run can tell the new table from the old one. `expect` is the table
 * as `casesFromRows` returns it, so the stored rows go through the same check before the comparison:
 * a null field counts as not given. The read, the check and the write are one synchronous step.
 */
export function writeTickets(next: unknown[], { expect }: { expect: unknown[] }): void {
  const tables = readTables();
  const { revision, rows } = tables.tickets;
  if (!isDeepStrictEqual(casesFromRows(rows, { source: 'tickets table' }), expect)) {
    throw new Error(
      'The table "tickets" changed since it was loaded, so nothing was saved. Review the reloaded table and diff before saving again.',
    );
  }
  writeTables({ ...tables, tickets: { revision: revision + 1, rows: next } });
}
