import { readFileSync } from 'node:fs';
import { defineEval, infrastructureError, isInfrastructureError, runEval } from '@trialkit/core';
import { expect, it } from 'vitest';
import { embeddingSimilarity, openaiEmbedding } from '../src/embedding.js';
import { openaiCompatible, openaiDecisions } from '../src/openai.js';
import { typesafeDecisions } from '../src/typesafe.js';
import { aCase, rejection } from './helpers.js';

const { apiKey, baseUrl, detail, spellings, urls, delimiters } = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/model-client-diagnostics.json', import.meta.url),
    'utf8',
  ),
) as {
  apiKey: string;
  baseUrl: string;
  detail: string;
  spellings: string[];
  urls: { value: string; hides: string[] }[];
  delimiters: string[];
};
const diagnostic = [detail, ...spellings, ...urls.map(({ value }) => value)].join(' ');
const forbidden = [...spellings, ...urls.flatMap(({ hides }) => hides)];
const options = { apiKey, baseUrl, model: 'm' };
const models = { text: 'm', vision: 'm', decisions: 'm', embedding: 'm' };
const chat = { messages: [] };
const vision = { system: 'system', parts: [], jsonSchema: { name: 'reply', schema: {} } };
const decisions = { state: {}, questions: [] };

function clean(error: Error, text: string): void {
  expect(error.message).toContain(text);
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
    for (const secret of forbidden) expect(String(cause.stack)).not.toContain(secret);
  }
}

it('redacts status diagnostics in every credential-aware port', async () => {
  const fetch = async () =>
    Response.json({ error: { type: 'invalid_key', message: diagnostic } }, { status: 401 });
  const ports = openaiCompatible({ apiKey, baseURL: baseUrl, models, fetch });
  for (const invoke of [
    () => ports.model.generate(chat),
    () => ports.vision.generate(vision),
    () => ports.decisions.decide(decisions),
    () => ports.embedding.embed(['text']),
    () => openaiEmbedding({ ...options, fetch }).embed(['text']),
    () => openaiDecisions({ ...options, fetch }).decide(decisions),
    () => typesafeDecisions({ ...options, fetch }).decide(decisions),
  ]) {
    const error = await rejection(invoke());
    expect(isInfrastructureError(error)).toBe(true);
    clean(error, `HTTP 401 invalid_key: ${detail}`);
  }
});

it.each(['envelope', 'choice'])('redacts a metered Chat error on the %s', async (where) => {
  const problem = { type: apiKey, code: 'blocked', message: diagnostic };
  const body =
    where === 'envelope'
      ? { error: problem, usage: { prompt_tokens: 7 } }
      : { choices: [{ error: problem, finish_reason: 'stop' }], usage: { prompt_tokens: 7 } };
  const ports = openaiCompatible({
    apiKey,
    baseURL: baseUrl,
    models,
    fetch: async () => Response.json(body),
  });
  for (const invoke of [() => ports.model.generate(chat), () => ports.vision.generate(vision)]) {
    const error = await rejection(invoke());
    expect(isInfrastructureError(error)).toBe(true);
    expect(error).toMatchObject({ usage: { inputTokens: 7 } });
    clean(error, `blocked: ${detail}`);
  }
});

it.each([false, true])(
  'redacts a thrown Fetch error and its cause (marked: %s)',
  async (marked) => {
    const cause = new Error(diagnostic);
    const failure = marked
      ? infrastructureError(diagnostic, { cause })
      : new Error(diagnostic, { cause });
    const model = openaiEmbedding({
      ...options,
      fetch: async () => {
        throw failure;
      },
    });
    const error = await rejection(model.embed(['text']));
    expect(isInfrastructureError(error)).toBe(true);
    clean(error, detail);
    expect(error).not.toBe(failure);
    expect(error.cause).not.toBe(failure);
  },
);

it.each(urls)('does not print a rejected standalone endpoint %#', ({ value }) => {
  for (const make of [openaiDecisions, typesafeDecisions]) {
    expect(() => make({ ...options, baseUrl: value })).toThrow(/baseUrl.*a redacted URL/);
  }
});

it.each(delimiters)('rejects empty URL components in %s', (value) => {
  expect(() => openaiCompatible({ apiKey, baseURL: value, models })).toThrow(/baseURL/);
  for (const make of [openaiDecisions, typesafeDecisions]) {
    expect(() => make({ ...options, baseUrl: value })).toThrow(/baseUrl.*a redacted URL/);
  }
});

it('records the redacted HTTP error on the embedding trial', async () => {
  const model = openaiEmbedding({
    ...options,
    fetch: async () => Response.json({ error: { message: diagnostic } }, { status: 401 }),
  });
  const run = await runEval(
    defineEval({
      name: 'embedding provider error',
      dataset: { cases: [aCase('case', 'input', 'expected')] },
      task: () => 'actual',
      scorers: [embeddingSimilarity({ model, threshold: 0.5 })],
    }),
  );
  const trial = run.cases[0]?.trials[0];
  expect(trial).toMatchObject({ outcome: 'error', errorClass: 'infrastructure' });
  expect(trial?.error?.message).toContain(detail);
  for (const secret of forbidden) expect(JSON.stringify(trial?.error)).not.toContain(secret);
});
