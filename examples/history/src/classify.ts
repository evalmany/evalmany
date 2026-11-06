export type Category = 'billing' | 'account' | 'bug' | 'other';

/**
 * `priority` checks categories in the order billing, account, bug, other.
 * `first-match` picks whichever category keyword appears earliest in the ticket.
 */
export type Revision = 'priority' | 'first-match';

const RULES: readonly { category: Category; terms: readonly string[] }[] = [
  { category: 'billing', terms: ['charged', 'refund', 'invoice'] },
  { category: 'account', terms: ['password', 'log in', 'session'] },
  { category: 'bug', terms: ['crashes', 'error 500'] },
  { category: 'other', terms: ['dark mode', 'thanks'] },
];

export function classify(ticket: string, revision: Revision = 'priority'): Category {
  const lower = ticket.toLowerCase();
  if (revision === 'priority') {
    for (const { category, terms } of RULES) {
      if (terms.some((term) => lower.includes(term))) return category;
    }
    return 'other';
  }
  let bestCategory: Category = 'other';
  let bestIndex = Number.POSITIVE_INFINITY;
  for (const { category, terms } of RULES) {
    for (const term of terms) {
      const index = lower.indexOf(term);
      if (index !== -1 && index < bestIndex) {
        bestIndex = index;
        bestCategory = category;
      }
    }
  }
  return bestCategory;
}
