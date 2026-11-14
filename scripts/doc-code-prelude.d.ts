// What the docs assume that the reader's app has. `check-doc-code.mjs` compiles each TypeScript block
// of the docs against this file and the built packages. Declare a name here only when no package
// exports it; a name that a package exports belongs in an import in the doc.
//
// The files of the app are modules whose name is a pattern: a pattern matches the end of a relative
// import of a doc (`./classify.ts`, `../src/classify.ts`). Where two patterns match one import, the
// one that comes first wins, so the longer path goes first.

declare module '*/openrouter.ts' {
  export const client: import('@trialkit/judge/openai').OpenAIChatClient;
}

declare module '*/src/classify.ts' {
  export function classify(
    client: import('@trialkit/judge/openai').OpenAIChatClient,
    model: string,
    ticket: string,
    signal?: AbortSignal,
  ): Promise<{ category: string }>;
}

declare module '*/classify.ts' {
  export function classify(text: string, options?: { signal?: AbortSignal }): Promise<string>;
}

declare module '*/triage.ts' {
  export function triageTicket(
    ticket: string,
    options: {
      client: import('@trialkit/judge/openai').OpenAIChatClient;
      model: string;
      signal?: AbortSignal;
    },
  ): Promise<{
    triage: { category: string; priority: number; summary: string };
    usage: import('@trialkit/core').UsageInput;
  }>;
}

declare module '*/fake-openai.ts' {
  export function fakeOpenAI(
    reply: () => { content: string },
  ): import('@trialkit/judge/openai').OpenAIChatClient;
}

declare module '*/evaluation.ts' {
  export const evaluation: import('@trialkit/core').EvalDefinition<string, { category: string }>;
}

declare module '*/judges.ts' {
  export const summary: import('@trialkit/core').Scorer<unknown, { summary: string }>;
}

/** The app's OpenAI SDK client, or any client with the same `chat.completions.create`. */
declare const client: import('@trialkit/judge/openai').OpenAIChatClient;

/** The model of a judge: `openaiModel`, `aiSdkModel` or `fromFunction` make one. */
declare const model: import('@trialkit/core').ModelClient;

/** The app's database. */
declare const db: { query(sql: string): Promise<Record<string, unknown>[]> };

/** The task of an eval whose cases come from a file or a table: its input is `unknown`. */
declare const task: (
  input: unknown,
  ctx: import('@trialkit/core').TrialContext,
) => Promise<{ category: string }>;

/** A tool of the agent. */
declare function executeTool(
  name: string,
  args: Record<string, unknown>,
  options: { signal: AbortSignal },
): Promise<unknown>;
