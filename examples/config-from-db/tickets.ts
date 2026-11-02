import type { EvalCase } from '@trialkit/core';

/**
 * What the rules of the production prompt give. The tag is the kind of the ticket: `trialkit compare`
 * shows a pass rate for each tag, and its gate fails when a case tagged `regression` goes from pass
 * to fail.
 */
export const tickets: EvalCase<string, string>[] = [
  // Plain: one clear problem.
  {
    id: 'double-charge',
    input: 'I was charged twice for my March subscription. Please refund one of the charges.',
    expected: 'billing',
    tags: ['plain'],
  },
  {
    id: 'share-error',
    input: 'When I click Share, the page shows an error 500 and no link appears.',
    expected: 'bug',
    tags: ['plain'],
  },
  {
    id: 'praise',
    input: 'Thanks, the new search is great!',
    expected: 'other',
    tags: ['plain'],
  },
  // The rule decides: the ticket states two problems, or one problem fits two categories, and the
  // first category in the prompt wins. These cases guard the rule: a config that makes one of them
  // go from pass to fail must not go live.
  {
    id: 'paid-still-free',
    input: 'You charged my card $29 for Pro an hour ago, but the app still shows the Free plan.',
    expected: 'billing',
    tags: ['regression'],
  },
  {
    id: 'login-after-update',
    input:
      'Since your last update I cannot log in. It says my password is wrong, but it is not. Is this a bug?',
    expected: 'account',
    tags: ['regression'],
  },
  {
    id: 'crash-and-charge',
    input: 'The export to CSV crashes every time. Also, you charged my card twice this month.',
    expected: 'billing',
    tags: ['regression'],
  },
  {
    id: 'feature-and-login',
    input:
      "Hi! A dark mode would be great for working at night. Also, since this morning the app does not let me log in: it shows 'session expired' every time.",
    expected: 'account',
    tags: ['regression'],
  },
];
