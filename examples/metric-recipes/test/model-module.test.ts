// The model module of the README, run against a fake `fetch`: no network, no key, no paid call. The
// test writes the first `js` block of the README as a module and imports it, so a README that
// breaks the module breaks the test.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isInfrastructureError, type ModelClient, type ModelRequest } from '@trialkit/core';
import { describeValue } from '@trialkit/core/util';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

const readme = fileURLToPath(new URL('../README.md', import.meta.url));
// Inside node_modules, so that the module finds `@trialkit/core` as the example does, and Git
// ignores what a stopped test leaves.
const scratch = fileURLToPath(new URL('../node_modules/', import.meta.url));

interface JudgeModule {
  model: ModelClient;
  settings: Record<string, unknown>;
}

const REQUEST: ModelRequest = {
  messages: [
    { role: 'system', content: 'Grade the answer.' },
    { role: 'user', content: 'Is the sky blue?' },
  ],
  jsonSchema: { name: 'verdict', schema: { type: 'object' } },
};

/** What OpenRouter answers, as the module reads it. */
function chatReply(finishReason: string | null = 'stop') {
  return {
    model: 'deepseek/deepseek-v4.1-flash-1017',
    provider: 'DeepInfra',
    choices: [
      {
        finish_reason: finishReason,
        message: { role: 'assistant', content: '{"reason":"Blue.","pass":true}' },
      },
    ],
    usage: {
      prompt_tokens: 200,
      completion_tokens: 80,
      completion_tokens_details: { reasoning_tokens: 60 },
      cost: 0.0002,
    },
  };
}

/** The first `js` block after the heading of the model module. */
async function moduleSource(): Promise<string> {
  const text = await readFile(readme, 'utf8');
  const section = text.slice(text.indexOf('## The model module'));
  const block = /```js\n([\s\S]*?)\n```/.exec(section)?.[1];
  if (block === undefined) throw new Error('The model module of the README has no js block');
  return `${block}\n`;
}

let folder: string | undefined;
let loads = 0;

/** Imports a fresh copy of the module with the environment variables of a run. */
async function load(env: Record<string, string> = {}): Promise<JudgeModule> {
  vi.stubEnv('OPENROUTER_API_KEY', 'test-key');
  vi.stubEnv('JUDGE', undefined);
  vi.stubEnv('JUDGE_MAX_TOKENS', undefined);
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  folder ??= await mkdtemp(join(scratch, '.model-module-'));
  loads += 1;
  const file = join(folder, `judge-${loads}.mjs`);
  await writeFile(file, await moduleSource());
  return (await import(pathToFileURL(file).href)) as JudgeModule;
}

/** Replaces `fetch` with a function that answers `body`, and returns the requests it got. */
function fakeFetch(body: unknown) {
  const sent: { url: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { body: string }) => {
      sent.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
      return new Response(JSON.stringify(body), { status: 200 });
    }),
  );
  return sent;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

afterAll(async () => {
  if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe('the model module of the README', () => {
  it('returns the text, the provider that answered and the usage of a finished reply', async () => {
    const sent = fakeFetch(chatReply());
    const { model } = await load();
    expect(model.id).toBe('openrouter:deepseek/deepseek-v4.1-flash-1017');
    await expect(model.generate(REQUEST)).resolves.toEqual({
      text: '{"reason":"Blue.","pass":true}',
      model: 'deepseek/deepseek-v4.1-flash-1017 via DeepInfra',
      usage: { inputTokens: 200, outputTokens: 80, reasoningTokens: 60, cost: 0.0002 },
    });
    expect(sent.map(({ url }) => url)).toEqual(['https://openrouter.ai/api/v1/chat/completions']);
  });

  it.each(['length', 'content_filter'])(
    'raises an infrastructure error for a reply that ended with %s',
    async (reason) => {
      fakeFetch(chatReply(reason));
      const { model } = await load();
      const failure = await model.generate(REQUEST).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(isInfrastructureError(failure)).toBe(true);
      expect((failure as Error).message).toBe(`OpenRouter reply ended with ${reason}`);
    },
  );

  it.each([
    [undefined, 500],
    ['1000', 1000],
    ['2000', 2000],
  ])('reads the output limit from JUDGE_MAX_TOKENS (%s gives %s)', async (text, limit) => {
    const sent = fakeFetch(chatReply());
    const { model, settings } = await load(text === undefined ? {} : { JUDGE_MAX_TOKENS: text });
    await model.generate(REQUEST);
    expect(settings['max_tokens']).toBe(limit);
    expect(sent[0]?.body['max_tokens']).toBe(limit);
  });

  it.each([
    ['deepseek', 'deepseek/deepseek-v4.1-flash-1017', 'deepinfra/fp8', 0],
    ['haiku', 'anthropic/claude-haiku-5.5', 'anthropic', null],
  ])('%s: pins the provider and turns reasoning off', async (judge, id, provider, temperature) => {
    const sent = fakeFetch(chatReply());
    const { model, settings } = await load({ JUDGE: judge as string });
    await model.generate(REQUEST);
    expect(settings).toEqual({ temperature, provider, reasoning_effort: 'none', max_tokens: 500 });
    expect(sent[0]?.body).toMatchObject({
      model: id,
      reasoning: { effort: 'none' },
      provider: { order: [provider], allow_fallbacks: false, require_parameters: true },
    });
  });

  it('refuses a JUDGE that is neither deepseek nor haiku', async () => {
    await expect(load({ JUDGE: 'gpt' })).rejects.toThrow(
      'JUDGE must be deepseek or haiku, got gpt',
    );
  });

  it.each(['abc', '0', '1.5', '-5', '1e3', ''])(
    'refuses a JUDGE_MAX_TOKENS that is no positive integer (%j)',
    async (text) => {
      await expect(load({ JUDGE_MAX_TOKENS: text })).rejects.toThrow(
        new Error(`JUDGE_MAX_TOKENS must be a positive integer, got ${describeValue(text)}`),
      );
    },
  );
});
