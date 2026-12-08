import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runEval } from '../src/index.js';
import { parseTime, requireTime } from '../src/time.js';
import { memoryReporter, scriptedEval } from './helpers.js';

const rows: { time: string; ms: number | null; note?: string }[] = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/times.json', import.meta.url), 'utf8'),
);

describe('parseTime', () => {
  it.each(rows)('reads $time as $ms ($note)', ({ time, ms }) => {
    expect(parseTime(time)).toBe(ms ?? undefined);
  });

  it('requires a time that a reader accepted, and refuses other text loudly', () => {
    expect(requireTime('2026-11-01T10:20:30.123Z')).toBe(1793528430123);
    expect(() => requireTime('2026-11-01T10:20:30')).toThrow(
      '"2026-11-01T10:20:30" is not an event time',
    );
  });

  it('reads the time of every event that core writes', async () => {
    const reporter = memoryReporter();
    await runEval(scriptedEval({ a: ['pass'], b: ['fail'] }), { reporters: [reporter] });
    expect(reporter.events.length).toBeGreaterThan(4);
    for (const { time } of reporter.events) expect(parseTime(time)).toBe(Date.parse(time));
  });
});
