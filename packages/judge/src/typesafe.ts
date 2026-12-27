import type { DecisionClient } from '@evalmany/core';
import { type DecisionHttpOptions, decisionHttp } from './decision-http.js';

export type { DecisionClient } from '@evalmany/core';
export type TypesafeDecisionsOptions = DecisionHttpOptions;

/** A TypeSafe System One client with an explicit key and model. */
export function typesafeDecisions(options: TypesafeDecisionsOptions): DecisionClient {
  return decisionHttp('typesafe', options);
}
