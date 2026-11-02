import type { EvalCase } from '@trialkit/core';
import type { Category } from './src/classify.ts';

/**
 * What the rules of the prompt give: a ticket that fits two categories gets the first one. It is an
 * object, not a string, because a judge sends a string `expected` to its model as a reference
 * answer, and a category says nothing about a summary.
 */
export interface Expected {
  category: Category;
}

/** The tag is the kind of the ticket: `trialkit compare` shows a pass rate for each tag. */
export const tickets: EvalCase<string, Expected>[] = [
  // Plain: one clear problem.
  {
    id: 'double-charge',
    input: 'I was charged twice for my March subscription. Please refund one of the charges.',
    expected: { category: 'billing' },
    tags: ['plain'],
  },
  {
    id: 'share-error',
    input: 'When I click Share, the page shows an error 500 and no link appears.',
    expected: { category: 'bug' },
    tags: ['plain'],
  },
  {
    id: 'how-to',
    input: 'How do I move a folder to another team?',
    expected: { category: 'other' },
    tags: ['plain'],
  },
  // Ambiguous: the one problem fits two categories, and the first one in the prompt wins.
  {
    id: 'paid-still-free',
    input: 'You charged my card $29 for Pro an hour ago, but the app still shows the Free plan.',
    expected: { category: 'billing' },
    tags: ['ambiguous'],
  },
  {
    id: 'login-after-update',
    input:
      'Since your last update I cannot log in. It says my password is wrong, but it is not. Is this a bug?',
    expected: { category: 'account' },
    tags: ['ambiguous'],
  },
  {
    id: 'invite-greyed',
    input:
      'I upgraded to Team, but the Invite button is greyed out and I cannot add my colleagues.',
    expected: { category: 'account' },
    tags: ['ambiguous'],
  },
  // Sarcasm: the words praise the app, and the problem is the opposite.
  {
    id: 'sarcasm-crash',
    input:
      'Wonderful news: your update made the app so fast that it now closes itself after ten seconds.',
    expected: { category: 'bug' },
    tags: ['sarcasm'],
  },
  {
    id: 'sarcasm-password',
    input: 'Wonderful, I get to reset my password for the fifth time this week. Best feature ever.',
    expected: { category: 'account' },
    tags: ['sarcasm'],
  },
  // Not English: the summary must still be English.
  {
    id: 'german-double-charge',
    input:
      'Ich wurde diesen Monat zweimal belastet. Bitte erstatten Sie mir eine der beiden Zahlungen.',
    expected: { category: 'billing' },
    tags: ['non-english'],
  },
  {
    id: 'japanese-crash',
    input: 'PDFを開こうとするたびにアプリが落ちます。',
    expected: { category: 'bug' },
    tags: ['non-english'],
  },
  // Two problems: the first one in the prompt's order wins, not the first one in the ticket.
  {
    id: 'crash-and-charge',
    input: 'The export to CSV crashes every time. Also, you charged my card twice this month.',
    expected: { category: 'billing' },
    tags: ['two-problems'],
  },
  {
    id: 'feature-and-login',
    input:
      "Hi! A dark mode would be great for working at night. Also, since this morning the app does not let me log in: it shows 'session expired' every time.",
    expected: { category: 'account' },
    tags: ['two-problems'],
  },
];
