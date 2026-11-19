// Manual only. This makes a paid model call. It prints a fixture row; it never edits a fixture.
// Build @trialkit/judge first, then run:
// node packages/judge/record-model-replies.mjs --paid chat|responses|anthropic MODEL [--temperature=0]
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { anthropicModel } from './dist/esm/anthropic.js';
import { openaiModel } from './dist/esm/openai.js';

const [, , consent, provider, model, temperature, ...extra] = process.argv;
if (
  process.env.CI ||
  consent !== '--paid' ||
  !['chat', 'responses', 'anthropic'].includes(provider) ||
  !model ||
  (temperature !== undefined && temperature !== '--temperature=0') ||
  extra.length > 0
) {
  throw new Error(
    'Manual paid recording only: pass --paid chat|responses|anthropic MODEL [--temperature=0] outside CI',
  );
}
const apiKey =
  provider === 'anthropic' ? process.env.ANTHROPIC_API_KEY : process.env.OPENAI_API_KEY;
if (!apiKey)
  throw new Error(`Set ${provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY'}`);

let captured;
const recordingFetch = async (input, init) => {
  const response = await fetch(input, init);
  const body = await response.clone().json();
  captured = { status: response.status, headers: { 'content-type': 'application/json' }, body };
  return response;
};
const client =
  provider === 'anthropic'
    ? anthropicModel({
        client: new Anthropic({ apiKey, maxRetries: 0, fetch: recordingFetch }),
        model,
      })
    : openaiModel({
        client: new OpenAI({ apiKey, maxRetries: 0, fetch: recordingFetch }),
        model,
        api: provider,
      });
const request = {
  messages: [{ role: 'user', content: 'Return a JSON object with pass set to true.' }],
  maxOutputTokens: 128,
  jsonSchema: {
    name: 'verdict',
    schema: {
      type: 'object',
      properties: { pass: { type: 'boolean' } },
      required: ['pass'],
      additionalProperties: false,
    },
  },
};
if (temperature !== undefined) request.temperature = 0;
let reply;
let error;
try {
  reply = await client.generate(request);
} catch (cause) {
  error = captured?.body?.error?.message ?? cause.message;
}
if (!captured) throw new Error('The provider returned no JSON response');
const retried = [408, 409, 429].includes(captured.status) || captured.status >= 500;
const result = {
  id: 'recorded-answer',
  source: 'recorded',
  ...captured,
  ...(error ? { error } : { reply }),
  ...(captured.status >= 400 && { retried }),
};
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
