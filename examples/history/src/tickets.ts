import type { EvalCase } from '@trialkit/core';
import type { Category } from './classify.ts';

export const tickets: readonly EvalCase<string, Category>[] = [
  {
    id: 'double-charge',
    input: 'I was charged twice for my March invoice.',
    expected: 'billing',
    tags: ['plain'],
  },
  {
    id: 'password-reset',
    input: 'The password reset link says my session expired.',
    expected: 'account',
    tags: ['plain'],
  },
  {
    id: 'export-crash',
    input: 'Clicking Export CSV crashes with error 500.',
    expected: 'bug',
    tags: ['plain'],
  },
  {
    id: 'dark-mode',
    input: 'Thanks for the update! A dark mode would be great.',
    expected: 'other',
    tags: ['plain'],
  },
  {
    id: 'crash-and-charge',
    input: 'Clicking Export CSV crashes with error 500, and I was charged twice.',
    expected: 'billing',
    tags: ['regression'],
  },
  {
    id: 'feature-and-login',
    input: 'A dark mode would be great, and since this morning I cannot log in.',
    expected: 'account',
    tags: ['regression'],
  },
];
