// A file of the app that a pattern module of `doc-code-prelude.d.ts` cannot name: `./src/classify.ts`
// takes the client, and `../src/classify.ts` (the pattern `*/classify.ts`) takes the text. No doc
// imports this file now. `test/check-doc-code.test.mjs` uses it to prove that the check tells the two
// apart, so that a doc which needs such a file can add it here.
import type { OpenaiChatClient } from '@trialkit/judge/openai';

export declare function classify(
  client: OpenaiChatClient,
  model: string,
  ticket: string,
  signal?: AbortSignal,
): Promise<{ category: string }>;
