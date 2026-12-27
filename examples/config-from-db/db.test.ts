import type * as Fs from 'node:fs';
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { casesFromRows } from '@evalmany/core';
import { expect, it, vi } from 'vitest';
import { CANDIDATE, PRODUCTION, queryTickets, readConfig, writeCandidate } from './src/db.ts';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof Fs>();
  return { ...fs, writeFileSync: vi.fn(fs.writeFileSync) };
});

it('preserves both tables when a write stops partway through', () => {
  const folder = mkdtempSync(join(tmpdir(), 'evalmany-db-'));
  const path = join(folder, 'db.json');
  try {
    copyFileSync(new URL('./db.json', import.meta.url), path);
    vi.stubEnv('DB_FILE', path);
    const before = readFileSync(path);
    const candidate = readConfig(CANDIDATE);
    vi.mocked(writeFileSync).mockImplementationOnce((target) => {
      writeFileSync(target, '{"configs":');
      throw new Error('disk full');
    });
    expect(() => writeCandidate({ ...candidate, effort: 'high' }, { expect: candidate })).toThrow(
      'disk full',
    );
    expect(readFileSync(path)).toEqual(before);
    expect(readdirSync(folder)).toEqual(['db.json']);
  } finally {
    vi.unstubAllEnvs();
    rmSync(folder, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === 'win32')('keeps a private database private after a save', () => {
  const folder = mkdtempSync(join(tmpdir(), 'evalmany-db-mode-'));
  const path = join(folder, 'db.json');
  try {
    copyFileSync(new URL('./db.json', import.meta.url), path);
    chmodSync(path, 0o600);
    vi.stubEnv('DB_FILE', path);
    const candidate = readConfig(CANDIDATE);
    writeCandidate({ ...candidate, effort: 'high' }, { expect: candidate });
    expect(statSync(path).mode & 0o777).toBe(0o600);
  } finally {
    vi.unstubAllEnvs();
    rmSync(folder, { recursive: true, force: true });
  }
});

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
