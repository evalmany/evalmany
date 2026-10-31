// Unit tests: the real request builder, SDK call and reply parser, with a fake HTTP response.
// No model, no key, no cost; they run on every PR.
import OpenAI from 'openai';
import { describe, expect, it } from 'vitest';
import { modelFromEnv } from '../src/model.ts';
import { parseTriage, triageTicket } from '../src/triage.ts';

function clientReplying(content: string | null, seen: unknown[] = []): OpenAI {
  const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
    seen.push(JSON.parse(String(init?.body)));
    const body = {
      id: 'c1',
      object: 'chat.completion',
      created: 0,
      model: 'fake',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
      usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
    };
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  };
  return new OpenAI({ apiKey: 'test', baseURL: 'http://fake.invalid/v1', fetch, maxRetries: 0 });
}

describe('triageTicket', () => {
  it('sends the prompt with a strict JSON schema and returns the triage and usage', async () => {
    const seen: unknown[] = [];
    const client = clientReplying(
      '{"category":"billing","priority":2,"summary":"Double charge"}',
      seen,
    );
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
    await expect(triageTicket('x', { client: clientReplying(null), model: 'm' })).rejects.toThrow(
      'empty',
    );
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
});
