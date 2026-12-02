import { defineEval, runEval, type Span } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { isMisuse } from '../../core/src/errors.js';
import { type LoopCheckOptions, loopCheck } from '../src/index.js';
import { caseOf, ctx, readFixture } from './helpers.js';

interface LoopCase {
  name: string;
  options: LoopCheckOptions;
  spans?: Span[];
  pass?: boolean;
  reason?: string;
  data?: unknown;
  error?: string;
}

const fixture = readFixture<{
  version: string;
  cases: LoopCase[];
  invalidOptions: { options: LoopCheckOptions; error: string }[];
}>('loop-check.json');

describe('loopCheck shared contract', () => {
  it.each(fixture.cases)('$name', async (row) => {
    const scorer = loopCheck(row.options);
    expect(scorer.version).toBe(fixture.version);
    const args = {
      evalCase: caseOf(),
      output: 'forged output is not evidence',
      ctx,
      ...(row.spans !== undefined && { spans: row.spans }),
    };
    if (row.error !== undefined) {
      let thrown: unknown;
      try {
        await scorer.score(args);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain(row.error);
      expect(isMisuse(thrown)).toBe(true);
      const run = await runEval(
        defineEval({
          name: 'bad-loop-evidence',
          dataset: { cases: [{ id: 'c', input: '' }] },
          task: (_, trial) => {
            for (const span of row.spans ?? []) trial.span(span);
            return '';
          },
          scorers: [scorer],
        }),
      );
      expect(run.cases[0]?.outcome).toBe('error');
      expect(run.cases[0]?.trials[0]?.scores).toEqual([]);
    } else {
      expect(await scorer.score(args)).toEqual({
        value: Number(row.pass),
        pass: row.pass,
        reason: row.reason,
        data: row.data,
      });
    }
  });

  it.each(fixture.invalidOptions)('rejects $options at construction', ({ options, error }) => {
    expect(() => loopCheck(options)).toThrow(error);
  });

  it.each([NaN, Infinity, -Infinity])('rejects non-finite maxStagnant %s', (maxStagnant) => {
    expect(() => loopCheck({ maxStagnant })).toThrow('maxStagnant must be a finite integer');
  });

  it('rejects an unknown option and an explicit undefined limit', () => {
    expect(() => loopCheck({ maxStagnant: 1, extra: true } as LoopCheckOptions)).toThrow(
      '"extra" is not an option',
    );
    expect(() => loopCheck({ maxStagnant: undefined })).toThrow('set at least one check');
  });

  it('classifies malformed output as error and a stagnant run as fail', async () => {
    const chat = (spanId: string, text: string): Span => ({
      name: 'chat',
      spanId,
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.output.messages': [{ role: 'assistant', content: text }],
      },
      status: 'ok',
    });
    const result = await runEval(
      defineEval({
        name: 'loops',
        dataset: {
          cases: [
            { id: 'stagnant', input: 'stagnant' },
            { id: 'malformed', input: 'malformed' },
          ],
        },
        task: (input, trial) => {
          if (input === 'stagnant') {
            trial.span(chat('m1', 'Again'));
            trial.span(chat('m2', 'Again'));
          } else {
            trial.span({
              name: 'chat',
              spanId: 'm1',
              attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.output.messages': 'Again' },
              status: 'ok',
            });
          }
          return input;
        },
        scorers: [loopCheck({ maxStagnant: 1 })],
      }),
    );
    expect(result.cases.map(({ outcome }) => outcome)).toEqual(['fail', 'error']);
    expect(result.cases[0]?.trials[0]?.scores[0]).toMatchObject({
      name: 'loop-check',
      version: '3',
      value: 0,
      pass: false,
    });
    expect(result.cases[1]?.trials[0]?.scores).toEqual([]);
  });
});

it('counts ancestor names with linear parent-field work', () => {
  const work: number[] = [];
  for (const size of [16, 64]) {
    let reads = 0;
    const elapsed: number[] = [];
    for (let round = 0; round < 3; round++) {
      reads = 0;
      const spans: Span[] = Array.from({ length: size }, (_, index) => ({
        name: 'agent',
        spanId: `${index}`,
        status: 'ok',
        attributes: {},
        get parentSpanId() {
          reads++;
          return index === 0 ? undefined : `${index - 1}`;
        },
      }));
      const start = performance.now();
      const result = loopCheck({ maxRecursion: 1 }).score({ spans });
      elapsed.push(performance.now() - start);
      expect(result.data.recursion).toMatchObject({ count: 2, spanId: '1', spanIds: ['1', '0'] });
    }
    work.push(reads);
    console.log(`spans=${size} parent_reads=${reads} best_elapsed_ms=${Math.min(...elapsed)}`);
  }
  expect(work[1]).toBeLessThanOrEqual((work[0] ?? 0) * 8);
});

it('keeps forest diagnostics and selects violations in record order', () => {
  const span = (spanId: string, parentSpanId?: string): Span => ({
    name: 'agent',
    spanId,
    parentSpanId,
    attributes: {},
    status: 'ok',
  });
  for (const [spans, message] of [
    [[span('a'), span('a')], 'spanId "a" is not unique'],
    [[span('a', 'missing')], 'parentSpanId "missing" does not name a recorded span'],
    [[span('a', 'b'), span('b', 'a')], 'span "a" is in a parent cycle'],
  ] as const) {
    expect(() => loopCheck({ maxRecursion: 1 }).score({ spans })).toThrow(message);
  }
  const result = loopCheck({ maxRecursion: 1 }).score({
    spans: [
      span('later-child', 'middle'),
      span('first-child', 'root'),
      span('root'),
      span('middle', 'root'),
    ],
  });
  expect(result.data.recursion).toMatchObject({
    spanId: 'later-child',
    count: 3,
    spanIds: ['later-child', 'middle', 'root'],
  });
});
