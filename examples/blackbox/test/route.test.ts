// The routing rules, against the same notes the black-box eval scores. The eval does not import the
// router: this test is what keeps the product and the dataset on the same contract.
import { expect, test } from 'vitest';
import dataset from '../evals/notes.json' with { type: 'json' };
import { routeNote } from '../src/route.ts';

test('matches the black-box dataset', () => {
  for (const evalCase of dataset.cases) {
    expect({ id: evalCase.id, route: routeNote(evalCase.input) }).toEqual({
      id: evalCase.id,
      route: evalCase.expected,
    });
  }
});

test('uses the first matching queue, and urgency 1 only when the note is blocked', () => {
  expect(routeNote('My payment failed')).toMatchObject({ queue: 'billing', urgency: 2 });
  expect(routeNote('The app crashed')).toMatchObject({ queue: 'bug', urgency: 2 });
  expect(routeNote('Please reset my password.')).toMatchObject({ queue: 'account', urgency: 3 });
  expect(routeNote('Thanks,   the   export works.').title).toBe('Thanks, the export works.');
});
