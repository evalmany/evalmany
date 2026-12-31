import { readFileSync } from 'node:fs';
import { isInfrastructureError } from '@evalmany/core';
import { expect, it } from 'vitest';
import { openaiEmbedding } from '../src/embedding.js';
import { openaiCompatible, openaiDecisions } from '../src/openai.js';
import { typesafeDecisions } from '../src/typesafe.js';
import { jsonResponse } from './fake-fetch.js';
import { rejection } from './helpers.js';

interface ResponseCase {
  baseURL?: string;
  expectedBase: string;
  compatibleTypeScriptBase?: string;
  status: number;
  hint: boolean;
}
const { routes, responses, detail, hint } = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/model-client-routes.json', import.meta.url), 'utf8'),
) as {
  routes: { client: string; path: string; defaultBase?: string; pythonOnly?: boolean }[];
  responses: ResponseCase[];
  detail: string;
  hint: string;
};

async function invoke(client: string, baseURL: string | undefined, fetch: typeof globalThis.fetch) {
  const options = { apiKey: 'test-secret', model: 'm', fetch };
  const request = { state: {}, questions: [] };
  if (client === 'openai-decisions')
    return openaiDecisions({ ...options, baseURL }).decide(request);
  if (client === 'typesafe-decisions')
    return typesafeDecisions({ ...options, baseURL }).decide(request);
  if (baseURL === undefined) throw new Error(`Missing fixture base URL for ${client}`);
  if (client === 'openai-embedding')
    return openaiEmbedding({ ...options, baseURL }).embed(['text']);
  const ports = openaiCompatible({
    apiKey: options.apiKey,
    fetch,
    baseURL,
    models: { text: 'm', vision: 'm', decisions: 'm', embedding: 'm', transcription: 'm' },
  });
  switch (client) {
    case 'compatible-text':
      return ports.model.generate({ messages: [] });
    case 'compatible-vision':
      return ports.vision.generate({
        system: 'system',
        parts: [],
        jsonSchema: { name: 'reply', schema: {} },
      });
    case 'compatible-decisions':
      return ports.decisions.decide(request);
    case 'compatible-embedding':
      return ports.embedding.embed(['text']);
    case 'compatible-transcription':
      return ports.transcription.transcribe({
        pcm: new Uint8Array(32),
        sampleRateHz: 16000,
        channels: 1,
      });
    default:
      throw new Error(`Unknown fixture client: ${client}`);
  }
}

for (const { client, path, defaultBase } of routes.filter(({ pythonOnly }) => !pythonOnly)) {
  const cases =
    defaultBase === undefined
      ? responses
      : [...responses, { expectedBase: defaultBase, status: 404, hint: false }];
  it.each(cases)(`${client} under $expectedBase ($status)`, async (row: ResponseCase) => {
    const sent: string[] = [];
    const fetch: typeof globalThis.fetch = async (url) => {
      sent.push(String(url));
      return jsonResponse({ error: { message: detail } }, row.status);
    };
    const error = await rejection(invoke(client, row.baseURL, fetch));
    const expectedBase =
      (client.startsWith('compatible-') ? row.compatibleTypeScriptBase : undefined) ??
      row.expectedBase;
    expect(sent).toEqual([expectedBase + path]);
    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toMatch(new RegExp(`HTTP ${row.status}\\b`));
    expect(error.message).toContain(detail);
    expect(error.message).not.toContain(expectedBase);
    if (row.hint) expect(error.message).toContain(hint);
    else expect(error.message).not.toContain(hint);
  });
}

it.each([
  ['openai-decisions', 'decisions'],
  ['typesafe-decisions', 'systemone'],
])('trims surrounding whitespace before appending the %s endpoint', async (client, path) => {
  const sent: string[] = [];
  const fetch: typeof globalThis.fetch = async (url) => {
    sent.push(String(url));
    return jsonResponse({ error: { message: detail } }, 404);
  };
  await rejection(invoke(client, ' https://provider.invalid/v1/ \t', fetch));
  expect(sent).toEqual([`https://provider.invalid/v1/${path}`]);
});

it.each([openaiEmbedding, openaiDecisions, typesafeDecisions])(
  'names the baseURL option for %s',
  (make) => {
    const options = { apiKey: 'test-secret', model: 'm', baseURL: 'https://provider.invalid/v1' };
    expect(() => make({ ...options, ...{ baseUrl: options.baseURL } })).toThrow(
      /did you mean "baseURL"/,
    );
  },
);
