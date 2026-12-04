// App modules imported by the TypeScript examples. These patterns match the end of an import
// path. When a pattern cannot distinguish paths, use a file in `doc-code-app/` instead.
// Do not declare globals: each block imports or defines the names it uses.

declare module '*/classify.ts' {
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
    client: import('@trialkit/judge/openai').OpenaiChatClient,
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
      client: import('@trialkit/judge/openai').OpenaiChatClient;
      model: string;
      signal?: AbortSignal;
    },
  ): Promise<{
    triage: { category: string; priority: number; summary: string };
    usage: import('@trialkit/core').UsageInput;
  }>;

  /** The function of the studio files: the config picks the model. */
  export function triage(
    client: import('@trialkit/judge/openai').OpenaiChatClient,
    config: { model: string },
    input: string,
  ): Promise<string>;
}

declare module '*/judges.ts' {
  export const summary: import('@trialkit/core').Scorer<
    { ticket: string; internalNote: string },
    { summary: string }
  >;
}
