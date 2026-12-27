// The supported-claim fraction of a long answer: your model extracts the factual claims, a decision
// client answers one yes/no question per claim against the sources, and the score is the share of
// claims that the sources support. Copy this file and replace the prompt and the clients.
import {
  type DecisionClient,
  type DecisionQuestion,
  infrastructureError,
  type ModelClient,
} from '@evalmany/core';

/** The prompt that extracts the claims. Your own wording is fine: nothing else reads it. */
export const EXTRACT_PROMPT =
  'List the factual claims of the answer, one self-contained statement each, in your own words. ' +
  'Skip opinions, questions and hedges. Reply as JSON: {"claims": ["..."]}.';

export interface ClaimResult {
  claim: string;
  /** The yes probability of the question "do the sources support this claim?". */
  probability: number;
  supported: boolean;
}

export interface ClaimsScore {
  /** The share of supported claims; 1 when the answer has no claim. */
  score: number;
  claims: ClaimResult[];
}

/**
 * Step 1: your model extracts the claims of the answer. A reply that cannot be read is an
 * infrastructure error (the trial ends in `error`), not a failed score, and its text stays out of
 * the message.
 */
export async function extractClaims(
  model: ModelClient,
  answer: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const reply = await model.generate(
    {
      messages: [
        { role: 'system', content: EXTRACT_PROMPT },
        { role: 'user', content: JSON.stringify({ answer }) },
      ],
      jsonSchema: {
        name: 'claims',
        schema: {
          type: 'object',
          properties: { claims: { type: 'array', items: { type: 'string' } } },
          required: ['claims'],
          additionalProperties: false,
        },
      },
    },
    signal,
  );
  let claims: unknown;
  try {
    claims = ((reply.json ?? JSON.parse(reply.text)) as { claims?: unknown }).claims;
  } catch (cause) {
    throw infrastructureError('the extractor reply is not JSON', { cause });
  }
  if (!(Array.isArray(claims) && claims.every((claim) => typeof claim === 'string'))) {
    throw infrastructureError('the extractor must reply {"claims": [string, ...]}');
  }
  return claims;
}

/**
 * Steps 2 and 3: one yes/no question per claim in one decision request, then the fraction of the
 * claims whose yes probability is at least `threshold` (default 0.5).
 */
export async function supportedFraction(options: {
  model: ModelClient;
  decisions: DecisionClient;
  answer: string;
  sources: readonly string[];
  threshold?: number;
  signal?: AbortSignal;
}): Promise<ClaimsScore> {
  const { model, decisions, answer, sources, threshold = 0.5, signal } = options;
  const claims = await extractClaims(model, answer, signal);
  if (claims.length === 0) return { score: 1, claims: [] };
  const questions: DecisionQuestion[] = claims.map((claim, index) => ({
    kind: 'yesNo',
    name: `claim${index + 1}`,
    text: `Do the sources support this claim? Claim: ${claim}`,
  }));
  const reply = await decisions.decide({ state: { sources: [...sources] }, questions }, signal);
  const results = claims.map((claim, index): ClaimResult => {
    const answered = reply.answers.find((item) => item.name === `claim${index + 1}`);
    if (answered?.kind !== 'yesNo') {
      throw infrastructureError(`the decision reply has no yes/no answer for claim ${index + 1}`);
    }
    return {
      claim,
      probability: answered.probability,
      supported: answered.probability >= threshold,
    };
  });
  return {
    score: results.filter(({ supported }) => supported).length / results.length,
    claims: results,
  };
}
