import { describe, expect, it } from 'vitest';
import { exact } from '../src/index.js';
import { readFixture, scoreOf } from './helpers.js';

const rows =
  readFixture<{ why: string; output: unknown; expected: unknown; pass: boolean }[]>(
    'scorer-sequences.json',
  );

describe('exact sequence parity', () => {
  it.each(rows)('$why', async ({ output, expected, pass }) => {
    expect((await scoreOf(exact({ ignoreCase: true }), output, expected)).pass).toBe(pass);
  });
});
