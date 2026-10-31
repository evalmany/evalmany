// Unit tests: the real request builder, SDK call and reply parser, with a fake HTTP response.
// No model, no key, no cost; they run on every change.
import { describe, expect, it } from 'vitest';
import { replayModel } from '../evals/replay.ts';
import { modelFromEnv } from '../src/model.ts';
import { parseTriage, triageTicket } from '../src/triage.ts';
import { type ChatRequestBody, fakeOpenAI } from './fake-openai.ts';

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

describe('replayModel', () => {
  it('fails loudly on a ticket that has no recording', async () => {
    const target = replayModel('replay:openrouter:z-ai/glm-5.3-flash');
    await expect(triageTicket('a ticket nobody recorded', target)).rejects.toThrow(/404/);
  });

  it('names the recorded models when one is missing', () => {
    expect(() => replayModel('replay:openai:nope')).toThrow('recorded models: ');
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
