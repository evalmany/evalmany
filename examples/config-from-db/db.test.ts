import type * as Fs from 'node:fs';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { casesFromRows } from '@trialkit/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CANDIDATE, PRODUCTION, queryTickets, readConfig, writeCandidate } from './src/db.ts';

// A full disk or a crash stops a write half-way. While `failing.write` is set, the mock writes the
// first bytes of the text, and then it throws. `failing.renames` makes that many renames fail as
// Windows does while another process has the file open.
const failing = vi.hoisted(() => ({ write: false, renames: 0, code: 'EPERM' }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>();
  return {
    ...actual,
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      if (!failing.write) return actual.writeFileSync(...args);
      const [path, data] = args;
      actual.writeFileSync(path, String(data).slice(0, 20));
      throw new Error('disk full');
    },
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (failing.renames === 0) return actual.renameSync(...args);
      failing.renames -= 1;
      throw Object.assign(new Error(`${failing.code}: operation not permitted, rename`), {
        code: failing.code,
      });
    },
  };
});

const COMMITTED = fileURLToPath(new URL('./db.json', import.meta.url));

// The code reads each of these fields, so a row that lacks one is a mistake that the model would
// only show later, as a failed case.
it.each([PRODUCTION, 'candidate'])('has a complete row %s', (name) => {
  expect(readConfig(name)).toEqual({
    model: expect.any(String),
    effort: expect.stringMatching(/^(low|medium|high)$/),
    systemPrompt: expect.any(String),
    firstPrompt: expect.stringContaining('{{ticket}}'),
    responseSchema: expect.any(Object),
  });
});

// A name is user input: a name from the command line must not find a member of `Object.prototype`,
// and the name of a table is not the name of a row.
it.each(['missing', 'constructor', '__proto__', 'configs', 'tickets'])(
  'has no row %s, and says which rows it has',
  (name) => {
    expect(() => readConfig(name)).toThrow(
      `The database has no config "${name}". Its rows: production, candidate.`,
    );
  },
);

// The code reads the table through `casesFromRows`, and gives each input to the model call and each
// expected value to the scorer as text. The gate fails only for a case tagged `regression`, so a
// table without one would guard nothing.
it('has a table tickets of text cases, and guards the rule with cases tagged regression', async () => {
  const { revision, rows } = await queryTickets();

  expect(Number.isInteger(revision)).toBe(true);
  expect(revision).toBeGreaterThanOrEqual(1);
  const cases = casesFromRows(rows, { source: 'tickets table' });
  for (const { input, expected } of cases) {
    expect(input).toEqual(expect.any(String));
    expect(expected).toEqual(expect.any(String));
  }
  expect(cases.filter(({ tags }) => tags?.includes('regression'))).not.toEqual([]);
});

describe('a write to the database file', () => {
  let folder = '';
  let copy = '';

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'db-write-'));
    copy = join(folder, 'db.json');
    copyFileSync(COMMITTED, copy);
    vi.stubEnv('DB_FILE', copy);
  });

  afterEach(() => {
    failing.write = false;
    failing.renames = 0;
    failing.code = 'EPERM';
    vi.unstubAllEnvs();
    rmSync(folder, { recursive: true, force: true });
  });

  it('keeps the database as it was when the write stops half-way, and leaves no temporary file', () => {
    const before = readFileSync(copy, 'utf8');
    const candidate = readConfig(CANDIDATE);
    failing.write = true;

    expect(() => writeCandidate({ ...candidate, effort: 'high' }, { expect: candidate })).toThrow(
      'disk full',
    );

    expect(readFileSync(copy, 'utf8')).toBe(before);
    expect(readdirSync(folder)).toEqual(['db.json']);
  });

  it('leaves only the database file after a write that works', () => {
    const candidate = readConfig(CANDIDATE);

    writeCandidate({ ...candidate, effort: 'high' }, { expect: candidate });

    expect(readConfig(CANDIDATE).effort).toBe('high');
    expect(readdirSync(folder)).toEqual(['db.json']);
  });

  it.each(['EPERM', 'EBUSY'])('tries the rename again while the file is held (%s)', (code) => {
    const candidate = readConfig(CANDIDATE);
    failing.code = code;
    failing.renames = 2;

    writeCandidate({ ...candidate, effort: 'high' }, { expect: candidate });

    expect(failing.renames).toBe(0);
    expect(readConfig(CANDIDATE).effort).toBe('high');
    expect(readdirSync(folder)).toEqual(['db.json']);
  });

  it('gives up after ten held renames and keeps the database as it was', () => {
    const before = readFileSync(copy, 'utf8');
    const candidate = readConfig(CANDIDATE);
    failing.renames = 10;

    expect(() => writeCandidate({ ...candidate, effort: 'high' }, { expect: candidate })).toThrow(
      'EPERM',
    );

    expect(readFileSync(copy, 'utf8')).toBe(before);
    expect(readdirSync(folder)).toEqual(['db.json']);
  });
});
