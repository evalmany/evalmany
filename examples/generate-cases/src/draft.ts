import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeCases } from '@trialkit/cases/write';
import { fromFunction, type ModelClient } from '@trialkit/core';
import { readCases } from '@trialkit/core/node';
import { generateCases } from '@trialkit/judge/generate';

export const SEEDS = fileURLToPath(new URL('../seeds.jsonl', import.meta.url));

/**
 * A stand-in for the app's model, so that the example runs offline. It drafts four tickets and
 * repeats one seed case, which `generateCases` drops. A real script passes `openaiModel({ client,
 * model })` or `aiSdkModel({ model })` here, with credentials from the app's settings.
 */
export function fakeDrafter(): ModelClient {
  return fromFunction('fake:drafter', async () => ({
    model: 'fake-drafter-1',
    text: JSON.stringify({
      cases: [
        { input: 'My card was declined, but the money left my account.', expected: 'billing' },
        { input: 'I cannot log in after I changed my phone.', expected: 'account' },
        { input: 'The export button does nothing on Safari.', expected: 'bug' },
        { input: 'Please add a dark mode.', expected: null },
      ],
    }),
  }));
}

/** Drafts cases from the seeds, and writes them to `draft.yaml` in the folder for review. */
export async function draftCases(folder: string) {
  const seeds = await readCases(SEEDS);
  const result = await generateCases({
    model: fakeDrafter(),
    source: { cases: seeds },
    count: 4,
    seed: 7,
  });
  const path = join(folder, 'draft.yaml');
  await writeCases(path, result.rows);
  return { path, result };
}
