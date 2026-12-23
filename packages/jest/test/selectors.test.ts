import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { rememberEvalBlock, testTarget } from '../src/selectors.js';

it('records how many Jest tests match the rerun name', () => {
  const stateKey = Symbol('JEST_STATE_SYMBOL');
  const block = () => ({
    type: 'describeBlock',
    name: 'eval',
    children: [
      { type: 'test', name: 'same' },
      { type: 'test', name: 'unique' },
    ],
  });
  const first = block();
  const second = block();
  second.children.pop();
  const state = { rootDescribeBlock: { children: [first, second] }, currentDescribeBlock: first };
  Reflect.set(globalThis, stateKey, state);
  try {
    rememberEvalBlock();
    state.currentDescribeBlock = second;
    rememberEvalBlock();

    const target = testTarget(resolve('eval.test.cjs'), 'eval same', 'same');
    expect(target?.('same')).toEqual({
      runner: 'jest',
      file: 'eval.test.cjs',
      name: 'eval same',
      exact: true,
      selectorMatches: 2,
    });
    expect(target?.('unique')).toEqual({
      runner: 'jest',
      file: 'eval.test.cjs',
      name: 'eval unique',
      exact: true,
    });
  } finally {
    Reflect.deleteProperty(globalThis, stateKey);
  }
});

it('omits a rerun target without Jest Circus state', () => {
  expect(testTarget(resolve('eval.test.cjs'), 'eval same', 'same')).toBeUndefined();
});
