import { describe, expect, it } from 'vitest';
import { createTestSuite } from '../src/adapter.js';
import { runEval } from '../src/run.js';
import type { Scorer } from '../src/types.js';
import { isolatedTests } from './adapter-support.js';
import { memoryReporter } from './helpers.js';

const pass = { value: 1, pass: true } as const;
const dataset = { cases: [{ id: 'a', input: 'x' }] };

/** Names and versions of the scores of the only trial that a test of the test form recorded. */
async function recordedBy(
  body: Parameters<typeof createTestSuite<string, string>>[2],
): Promise<string[]> {
  const reporter = memoryReporter();
  const suite = createTestSuite(
    'identity',
    { task: (input) => input, reporters: [reporter] },
    body,
  );
  const [test] = isolatedTests(suite);
  await test?.run();
  await suite.close();
  const completed = reporter.events.find((event) => event.type === 'TrialCompleted');
  if (completed?.type !== 'TrialCompleted') throw new Error('no TrialCompleted event');
  return completed.scores.map((score) => `${score.name}@${score.version}`);
}

describe('the identity of a scorer is read once', () => {
  it('records the name and version that the run validated, not what the scorer sets while scoring', async () => {
    const renaming: Scorer<unknown, unknown> = {
      name: 'valid',
      version: '1',
      score() {
        this.name = '';
        this.version = '';
        return pass;
      },
    };
    const result = await runEval({ name: 'identity', dataset, task: () => 1, scorers: [renaming] });

    expect(result.summary.ok).toBe(true);
    expect(result.cases[0]?.trials[0]?.scores.map(({ name, version }) => [name, version])).toEqual([
      ['valid', '1'],
    ]);
  });

  it('keeps two scorers apart when one takes the name of the other while scoring', async () => {
    const alpha: Scorer<unknown, unknown> = {
      name: 'alpha',
      version: '1',
      score() {
        this.name = 'check';
        return pass;
      },
    };
    const check: Scorer<unknown, unknown> = { name: 'check', version: '1', score: () => pass };
    const result = await runEval({
      name: 'identity',
      dataset,
      task: () => 1,
      scorers: [alpha, check],
    });

    expect(result.cases[0]?.trials[0]?.scores.map(({ name }) => name)).toEqual(['alpha', 'check']);
  });

  it('calls the score of the scorer with the scorer as its receiver', async () => {
    const seen: unknown[] = [];
    const scorer: Scorer<unknown, unknown> = {
      name: 'receiver',
      version: '1',
      score() {
        seen.push(this);
        return pass;
      },
    };
    await runEval({ name: 'identity', dataset, task: () => 1, scorers: [scorer] });

    expect(seen).toEqual([scorer]);
    expect(seen[0]).toBe(scorer);
  });

  it('runs the score that the run validated, also when the scorer replaces it', async () => {
    let original = 0;
    const scorer: Scorer<unknown, unknown> = {
      name: 'swapped',
      version: '1',
      score() {
        original++;
        this.score = () => ({ value: 0, pass: false });
        return pass;
      },
    };
    const result = await runEval({
      name: 'identity',
      dataset,
      task: () => 1,
      scorers: [scorer],
      trials: 2,
    });

    expect(original).toBe(2);
    expect(result.summary.ok).toBe(true);
  });

  it('records the identity that score() accepted in the test form', async () => {
    let reads = 0;
    const drifting: Scorer<unknown, unknown> = {
      get name() {
        return reads++ === 0 ? 'first' : 'assert';
      },
      get version() {
        return reads++ < 2 ? '1' : '';
      },
      score() {
        return pass;
      },
    };
    const renaming: Scorer<unknown, unknown> = {
      name: 'second',
      version: '1',
      score() {
        this.name = 'first';
        return pass;
      },
    };

    expect(
      await recordedBy((evalIt) =>
        evalIt('a', async ({ run, score }) => {
          const output = await run('x');
          await score(drifting, output);
          await score(renaming, output);
        }),
      ),
    ).toEqual(['first@1', 'second@1', 'assert@1']);
  });
});
