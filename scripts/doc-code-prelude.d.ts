// What the docs assume that the reader's app has. `check-doc-code.mjs` compiles each TypeScript block
// of the docs against this file and the built packages. Declare a name here only when no package
// exports it; a name that a package exports belongs in an import in the doc.
//
// The files of the app are modules whose name is a pattern: a pattern matches the end of a relative
// import of a doc (`./classify.ts`, `../src/classify.ts`). Where two patterns match one import, the
// one that comes first wins, so the longer path goes first. A pattern cannot tell `./src/x.ts` from
// `../src/x.ts`: a file that only one of them names is a real file in `doc-code-app/`, which
// `check-doc-code.mjs` merges with the folder of the blocks (`rootDirs`).

declare module '*/openrouter.ts' {
  export const client: import('@trialkit/judge/openai').OpenAIChatClient;
}

declare module '*/classify.ts' {
  export function classify(text: string, options?: { signal?: AbortSignal }): Promise<string>;
}

/** The same module, imported with no extension (a Jest or Vitest test does). */
declare module '*/classify' {
  export function classify(text: string, options?: { signal?: AbortSignal }): Promise<string>;
}

declare module '*/classify.eval' {
  export const classifyEval: import('@trialkit/core').EvalDefinition<string, string>;
}

declare module '*/triage.eval' {
  export const triageEval: import('@trialkit/core').EvalDefinition<string, string>;
}

/** The eval of a studio file: it takes the config. */
declare module '*/triage.eval.ts' {
  export function triageEval(
    client: import('@trialkit/judge/openai').OpenAIChatClient,
    config: { model: string },
  ): import('@trialkit/core').EvalDefinition<string, string>;
}

/** The module of the app that reads and writes its config and its cases (a studio file). */
declare module '*/src/db.ts' {
  export type Config = { model: string };
  export function readConfig(name: string): Config;
  export function readConfigSync(name: string): Config;
  export function writeCandidate(next: Config, options: { expect: Config }): void;
  export function queryTickets(): Promise<{ rows: unknown[] }>;
  export function readTicketsSync(): import('@trialkit/core').EvalCase<string, string>[];
  export function writeTickets(next: unknown[], options: { expect: unknown[] }): void;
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

  /** The function of the studio files: the config picks the model. */
  export function triage(
    client: import('@trialkit/judge/openai').OpenAIChatClient,
    config: { model: string },
    input: string,
  ): Promise<string>;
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

/** The `EvalDefinition` of an eval in the app. */
declare const definition: import('@trialkit/core').EvalDefinition<string, string>;

/** The result of `generateCases`: the rows of a draft. */
declare const result: import('@trialkit/judge/generate').GeneratedCases;

/** A Standard Schema (for example a Zod schema) of the object that a scorer checks. */
declare const person: import('@trialkit/scorers').StandardSchemaV1;

/** The task of an eval of a support bot: a question in, the reply and its passages out. */
declare function ask(input: { question: string }): Promise<{ text: string; passages: string[] }>;

/** The task of an eval of an agent that has tools and success criteria. */
declare function runAgent(input: {
  task: string;
  tools: import('@trialkit/judge').Tool[];
  successCriteria: string[];
}): Promise<unknown>;

/** The task of an eval of a conversation: the transcript goes in and comes out complete. */
declare function converse(input: {
  conversation: import('@trialkit/judge').Conversation;
}): Promise<{ conversation: import('@trialkit/judge').Conversation }>;

/** A conversation of the agent: the seed of a case, a recorded one, and the spans it recorded. */
declare const seed: import('@trialkit/judge').Conversation;
declare const conversation: import('@trialkit/judge').Conversation;
declare const spans: import('@trialkit/core').Span[];

/** The human labels of the decisions of the agent, by the id of the turn. */
declare const humanLabels: Record<string, boolean>;

/** Outputs of the summary judge that a person labeled. */
declare const labeledOutputs: import('@trialkit/judge').LabeledOutput<
  unknown,
  { summary: string }
>[];
