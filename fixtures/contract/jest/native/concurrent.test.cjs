const { expect, test } = require('@jest/globals');
const { describeEval, withDefaults } = require('@evalmany/jest');

test('refuses concurrent Jest tests', () => {
  for (const declare of [describeEval, withDefaults({}).describeEval]) {
    expect(() =>
      declare('unsafe', { concurrent: true, task: () => null }, () => {
        throw new Error('the declaration callback must not run');
      }),
    ).toThrow(/concurrent: true.*Jest.*expect.*remove concurrent/i);
  }
});
