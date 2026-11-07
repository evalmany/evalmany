// Deterministic, so the black-box eval can run offline. The eval does not import this file.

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
