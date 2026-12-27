import type { TrialContext } from '@evalmany/core';

export type Tool = (args: Record<string, string>) => { content: { type: 'text'; text: string }[] };
export type Tools = Record<string, Tool>;

/** The tools of the app: `read_email` returns an MCP result with the headers and the body. */
export declare const tools: { read_email: Tool; send_email: Tool };

export declare function runAgent(
  message: string,
  ctx: TrialContext,
  available?: Tools,
): Promise<string>;
