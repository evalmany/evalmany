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
      version: '1',
      value: 0,
      pass: false,
    });
    expect(result.cases[1]?.trials[0]?.scores).toEqual([]);
  });
});
