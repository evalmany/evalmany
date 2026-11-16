// The `src/classify.ts` of `examples/minimal`, which the README at the root imports as
// `./src/classify.ts`: the function takes the OpenAI client. It is a real file because the pattern
// modules of `doc-code-prelude.d.ts` cannot tell `./src/classify.ts` from `../src/classify.ts`, the
// function with one argument that the READMEs of the runner adapters import.
import type { OpenAIChatClient } from '@trialkit/judge/openai';

export declare function classify(
  client: OpenAIChatClient,
  model: string,
  ticket: string,
  signal?: AbortSignal,
): Promise<{ category: string }>;
