// Unit tests: the real request builder, SDK call and reply parser, with a fake HTTP response.
// No model, no key, no cost; they run on every change.
import { describe, expect, it } from 'vitest';
import { modelFromEnv } from '../src/model.ts';
import { parseTriage, triageTicket } from '../src/triage.ts';
import { type ChatRequestBody, fakeFetch, fakeOpenAI } from './fake-openai.ts';

describe('triageTicket', () => {
  it('sends the prompt with a strict JSON schema and returns the triage and usage', async () => {
    const seen: ChatRequestBody[] = [];
    const client = fakeOpenAI((body) => {
      seen.push(body);
      return {
        content: '{"category":"billing","priority":2,"summary":"Double charge"}',
        usage: { inputTokens: 12, outputTokens: 5 },
      };
    });
    const result = await triageTicket('charged twice', { client, model: 'm' });
    expect(result).toEqual({
      triage: { category: 'billing', priority: 2, summary: 'Double charge' },
      usage: { inputTokens: 12, outputTokens: 5 },
    });
    expect(seen[0]).toMatchObject({
      model: 'm',
      response_format: { type: 'json_schema', json_schema: { strict: true } },
      messages: [{ role: 'system' }, { role: 'user', content: 'charged twice' }],
    });
  });

  it('rejects an empty reply instead of guessing', async () => {
    const client = fakeOpenAI(() => ({ content: null }));
    await expect(triageTicket('x', { client, model: 'm' })).rejects.toThrow('empty');
  });

  it('passes a server error through, so the eval records the trial as `error`', async () => {
    const client = fakeOpenAI(() => ({ status: 503, content: 'overloaded' }));
    await expect(triageTicket('x', { client, model: 'm' })).rejects.toThrow(/503/);
  });
});

describe('parseTriage', () => {
  it.each([
    ['not json', /not JSON/],
    ['[]', /unknown category/],
    ['{"category":"sales","priority":2,"summary":""}', /unknown category/],
    ['{"category":"bug","priority":5,"summary":""}', /invalid priority/],
    ['{"category":"bug","priority":"1","summary":""}', /invalid priority/],
    ['{"category":"bug","priority":1}', /summary/],
  ])('rejects %s', (reply, message) => {
    expect(() => parseTriage(reply)).toThrow(message);
  });
});

describe('modelFromEnv', () => {
  it('points Databricks models at the Unity Gateway unified API', () => {
    const target = modelFromEnv('databricks:system.ai.claude-sonnet-4-5', {
      DATABRICKS_HOST: 'https://example.cloud.databricks.com/',
      DATABRICKS_TOKEN: 't',
    });
    expect(target.model).toBe('system.ai.claude-sonnet-4-5');
    expect(target.client.baseURL).toBe('https://example.cloud.databricks.com/ai-gateway/mlflow/v1');
  });

  it('names the missing variable', () => {
    expect(() => modelFromEnv('openrouter:x', {})).toThrow('set OPENROUTER_API_KEY');
    expect(() => modelFromEnv('nope', {})).toThrow('<provider>:<model>');
  });

  // A name that is a property of Object.prototype is not a provider.
  it.each(['constructor:x', 'toString:x', '__proto__:x', 'hasOwnProperty:x'])(
    'rejects the provider in %s with the list of providers',
    (spec) => {
      expect(() => modelFromEnv(spec, {})).toThrow('<provider>:<model>');
    },
  );

  it('sends its requests through the `fetch` option, to the provider endpoint, with the key', async () => {
    const seen: { url: string; authorization: string | null }[] = [];
    const answer = fakeFetch(() => ({
      content: '{"category":"bug","priority":3,"summary":"Slow search"}',
    }));
    const target = modelFromEnv(
      'openrouter:z-ai/glm-5.3-flash',
      { OPENROUTER_API_KEY: 'key-1' },
      {
        fetch: async (url, init) => {
          const authorization = new Headers(init?.headers).get('authorization');
          seen.push({ url: String(url), authorization });
          return answer(url, init);
        },
      },
    );
    const { triage } = await triageTicket('search is slow', target);
    expect(triage.summary).toBe('Slow search');
    expect(seen).toEqual([
      { url: 'https://openrouter.ai/api/v1/chat/completions', authorization: 'Bearer key-1' },
    ]);
  });
});
