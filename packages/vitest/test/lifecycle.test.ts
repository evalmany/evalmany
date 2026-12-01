import { afterAll, afterEach, beforeEach, expect, it } from 'vitest';
import { describeEval, type EvalTestContext } from '../src/index.js';

let setups = 0;
let teardowns = 0;
let previous = 0;
let calls = 0;

describeEval(
  'file hooks',
  { task: async (input: string) => input, trials: 3, reporters: [] },
  (evalIt) => {
    beforeEach(() => {
      expect(teardowns).toBe(setups);
      setups++;
      calls = 0;
    });
    afterEach(() => {
      teardowns++;
      expect(teardowns).toBe(setups);
    });

    const body = async ({ run, trial }: EvalTestContext<string, string>) => {
      if (trial === 1) {
        expect(setups).toBe(previous + 1);
        previous = setups;
      }
      expect(setups).toBe(previous);
      expect(++calls).toBe(trial);
      expect(await run('right')).toBe('right');
    };
    evalIt('first', body);
    evalIt('second', body);
  },
);

it('applies hooks declared by describeEval to tests outside the eval', () => {
  expect(setups).toBe(3);
  expect(teardowns).toBe(2);
  expect(calls).toBe(0);
});

afterAll(() => {
  expect(setups).toBe(3);
  expect(teardowns).toBe(3);
});
