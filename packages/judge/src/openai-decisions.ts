import type { DecisionClient } from '@trialkit/core';
import { type DecisionHttpOptions, decisionHttp } from './decision-http.js';

export type OpenaiDecisionsOptions = DecisionHttpOptions;

/** An OpenAI Decisions client with an explicit key and model. */
export function openaiDecisions(options: OpenaiDecisionsOptions): DecisionClient {
  return decisionHttp('openai', options);
}
