// The product: route a support note to a queue. Deterministic, so a black-box eval can run it
// offline. The eval does not import this file. It calls the HTTP service and scores the JSON.
//
// The first matching queue wins, in the order billing, bug, account; otherwise `other`. A match is
// a case-insensitive substring, not a whole word. Urgency is 1 when the note says the work is
// blocked (`today`, `down`, `can't`, `cannot`), 2 for billing and bug, and 3 otherwise. The title
// is the first 12 words.

const QUEUES = [
  { queue: 'billing', words: ['charg', 'refund', 'invoice', 'payment'] },
  { queue: 'bug', words: ['error', 'crash', 'fail', 'bug', 'broken', 'down'] },
  { queue: 'account', words: ['login', 'log in', 'password', 'account'] },
] as const;

const BLOCKED = ['today', 'down', "can't", 'cannot'] as const;

const TITLE_WORDS = 12;

export type Queue = 'billing' | 'bug' | 'account' | 'other';

export interface Route {
  queue: Queue;
  urgency: 1 | 2 | 3;
  title: string;
}

/** The queue, the urgency and the title for one note. The fake model returns this as JSON. */
export function routeNote(note: string): Route {
  const text = note.toLowerCase();
  const queue = queueOf(text);
  return { queue, urgency: urgencyOf(queue, text), title: titleOf(note) };
}

function queueOf(text: string): Queue {
  for (const entry of QUEUES) {
    if (entry.words.some((word) => text.includes(word))) return entry.queue;
  }
  return 'other';
}

function urgencyOf(queue: Queue, text: string): 1 | 2 | 3 {
  if (BLOCKED.some((word) => text.includes(word))) return 1;
  if (queue === 'billing' || queue === 'bug') return 2;
  return 3;
}

function titleOf(note: string): string {
  return note.trim().split(/\s+/).slice(0, TITLE_WORDS).join(' ');
}
