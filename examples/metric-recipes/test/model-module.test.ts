// The model module of `model-module.md`, run against a fake `fetch`: no network, no key, no paid
// call. The test writes the first `js` block of that file as a module and imports it, so a doc that
// breaks the module breaks the test.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  type DecisionClient,
  type DecisionRequest,
  isInfrastructureError,
  type ModelClient,
  type ModelRequest,
} from '@trialkit/core';
import { describeValue } from '@trialkit/core/util';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

const doc = fileURLToPath(new URL('../model-module.md', import.meta.url));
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

/** The first `js` block of the doc of the model module. */
async function moduleSource(index = 0): Promise<string> {
  const text = await readFile(doc, 'utf8');
  const block = [...text.matchAll(/```js\n([\s\S]*?)\n```/g)][index]?.[1];
  if (block === undefined) throw new Error(`The doc of the model module has no js block ${index}`);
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

/** Records retry delays and resumes immediately, with no wall-clock sleep. */
function fakeDelay() {
  const waits: number[] = [];
  vi.stubGlobal('setTimeout', (resume: () => void, milliseconds: number) => {
    waits.push(milliseconds);
    resume();
  });
  return waits;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

afterAll(async () => {
  if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe('the model module of model-module.md', () => {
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

  it.each([
    [undefined, 2000],
    ['7', 7000],
    ['0', 0],
    ['Thu, 01 Jan 1970 00:00:07 GMT', 7000],
    ['invalid', 2000],
    ['', 2000],
  ])('retries one 429, honoring Retry-After %s before succeeding', async (retryAfter, wait) => {
    const waits = fakeDelay();
    vi.spyOn(Date, 'now').mockReturnValue(0);
    let attempts = 0;
    const fetch = vi.fn(async () => {
      attempts += 1;
      return attempts === 1
        ? new Response('busy', {
            status: 429,
            headers: retryAfter === undefined ? {} : { 'Retry-After': retryAfter as string },
          })
        : new Response(JSON.stringify(chatReply()));
    });
    vi.stubGlobal('fetch', fetch);
    const { model } = await load();
    await expect(model.generate(REQUEST)).resolves.toMatchObject({
      text: '{"reason":"Blue.","pass":true}',
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(waits).toEqual([wait]);
  });

  it('releases a streaming 429 body before waiting and retrying', async () => {
    let occupied = false;
    let attempts = 0;
    const events: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        if (occupied) throw new Error('The only connection is still occupied');
        attempts += 1;
        events.push(`request ${attempts}`);
        if (attempts === 1) {
          occupied = true;
          return new Response(
            new ReadableStream({
              async cancel() {
                await Promise.resolve();
                occupied = false;
                events.push('cancelled');
              },
            }),
            { status: 429 },
          );
        }
        return new Response(JSON.stringify(chatReply()));
      }),
    );
    vi.stubGlobal('setTimeout', (resume: () => void, milliseconds: number) => {
      expect(occupied).toBe(false);
      events.push(`wait ${milliseconds}`);
      resume();
    });
    const { model } = await load();
    await expect(model.generate(REQUEST)).resolves.toMatchObject({
      text: '{"reason":"Blue.","pass":true}',
    });
    expect(attempts).toBe(2);
    expect(events).toEqual(['request 1', 'cancelled', 'wait 2000', 'request 2']);
  });

  it.each([429, 403, 503])(
    'bounds 429 retries and never retries HTTP %i otherwise',
    async (status) => {
      const waits = fakeDelay();
      const fetch = vi.fn(async () => new Response('busy', { status }));
      vi.stubGlobal('fetch', fetch);
      const { model } = await load();
      await expect(model.generate(REQUEST)).rejects.toThrow(`OpenRouter ${status}: busy`);
      expect(fetch).toHaveBeenCalledTimes(status === 429 ? 6 : 1);
      expect(waits).toEqual(status === 429 ? [2000, 4000, 8000, 16000, 32000] : []);
    },
  );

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
    ['8000', 8000],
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
    ['haiku-vertex', 'anthropic/claude-haiku-5.5', 'google-vertex/global', null],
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

  it('refuses a JUDGE outside the documented choices', async () => {
    await expect(load({ JUDGE: 'gpt' })).rejects.toThrow(
      'JUDGE must be deepseek, haiku or haiku-vertex, got gpt',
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

describe('the documented decision modules', () => {
  it.each(['typesafe', 'openai'] as const)(
    '%s reads the application key and uses the real adapter over fake fetch',
    async (provider) => {
      const sent: { url: string; body: Record<string, unknown>; authorization: unknown }[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init: RequestInit) => {
          sent.push({
            url,
            body: JSON.parse(String(init.body)),
            authorization: new Headers(init.headers).get('authorization'),
          });
          const answer =
            provider === 'typesafe'
              ? { type: 'noul', noul: 0.8 }
              : { name: 'q1', type: 'predicate', probability: 0.8 };
          return new Response(
            JSON.stringify({
              model: 'decision-snapshot',
              answers: provider === 'typesafe' ? { q1: answer } : [answer],
              usage: { input_tokens: 7, output_tokens: 1 },
            }),
            { status: 200 },
          );
        }),
      );
      vi.stubEnv(provider === 'typesafe' ? 'TYPESAFE_API_KEY' : 'OPENAI_API_KEY', 'test-key');
      vi.stubEnv('DECISION_MODEL', 'test-decision');
      folder ??= await mkdtemp(join(scratch, '.model-module-'));
      loads += 1;
      const file = join(folder, `decisions-${loads}.mjs`);
      await writeFile(file, await moduleSource(provider === 'typesafe' ? 1 : 2));
      // The doc module is generated at runtime, so no static import can name it.
      const supplied: { decisions: DecisionClient; settings: Record<string, unknown> } =
        await import(pathToFileURL(file).href);
      expect(supplied).not.toHaveProperty('model');
      expect(supplied.settings).toEqual({});
      expect(supplied.decisions.id).toBe(`${provider}:test-decision`);
      const request: DecisionRequest = {
        state: { answer: 'Blue.' },
        questions: [{ kind: 'yesNo', name: 'q1', text: 'Is it blue?' }],
      };
      await expect(supplied.decisions.decide(request)).resolves.toMatchObject({
        model: 'decision-snapshot',
        answers: [{ kind: 'yesNo', name: 'q1', probability: 0.8 }],
        usage: { inputTokens: 7, outputTokens: 1 },
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]?.url).toBe(
        provider === 'typesafe'
          ? 'https://api.typesafe.ai/v1/systemone'
          : 'https://api.openai.com/v1/decisions',
      );
      expect(sent[0]?.authorization).toBe('Bearer test-key');
      expect(sent[0]?.body['model']).toBe('test-decision');
      expect(sent[0]?.body).not.toHaveProperty('apiKey');
      if (provider === 'typesafe') expect(sent[0]?.body['state']).toEqual(request.state);
      else
        expect(sent[0]?.body['input']).toEqual([
          { role: 'user', content: [{ type: 'input_json', data: request.state }] },
        ]);
    },
  );
});

interface HybridModule {
  extractor: ModelClient;
  decisions: DecisionClient;
  fallback?: ModelClient;
  settings: Record<string, unknown>;
}

/** Imports the hybrid module of the doc (block 3; 4 for TypeSafe; 5 for TypeSafe with the fallback) next to the judge module. */
async function loadHybrid(
  block: 3 | 4 | 5,
  env: Record<string, string> = {},
): Promise<HybridModule> {
  vi.stubEnv('OPENROUTER_API_KEY', 'test-key');
  vi.stubEnv('TYPESAFE_API_KEY', 'test-key');
  vi.stubEnv('DECISION_MODEL', 'test-decision');
  vi.stubEnv('JUDGE', undefined);
  vi.stubEnv('JUDGE_MAX_TOKENS', undefined);
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  folder ??= await mkdtemp(join(scratch, '.model-module-'));
  loads += 1;
  const directory = join(folder, `hybrid-${loads}`);
  await mkdir(directory);
  await writeFile(join(directory, 'judge.mjs'), await moduleSource(0));
  await writeFile(join(directory, 'hybrid.mjs'), await moduleSource(3));
  const name = ['hybrid.mjs', 'hybrid-typesafe.mjs', 'hybrid-typesafe-fallback.mjs'][
    block - 3
  ] as string;
  if (block >= 4) await writeFile(join(directory, 'hybrid-typesafe.mjs'), await moduleSource(4));
  if (block === 5) await writeFile(join(directory, name), await moduleSource(5));
  return (await import(pathToFileURL(join(directory, name)).href)) as HybridModule;
}

/** What OpenRouter answers when the model replies with `content` as JSON. */
function answering(content: unknown) {
  const reply = chatReply();
  return {
    ...reply,
    choices: [
      {
        finish_reason: 'stop',
        message: { role: 'assistant', content: JSON.stringify(content) },
      },
    ],
  };
}

const QUESTIONS: DecisionRequest = {
  state: { answer: 'Blue.' },
  questions: [
    { kind: 'yesNo', name: 'q1', text: 'Is it blue?' },
    { kind: 'yesNo', name: 'q2', text: 'Is it green?' },
  ],
};

describe('the documented hybrid modules', () => {
  it.each([
    ['deepseek', { temperature: 0 }],
    ['haiku', {}],
  ])(
    '%s: the extractor is the text model and sends the temperature of settings',
    async (judge, sentTemperature) => {
      const sent = fakeFetch(chatReply());
      const supplied = await loadHybrid(3, { JUDGE: judge });
      expect(supplied).not.toHaveProperty('model');
      expect(supplied.extractor.id).toBe(
        judge === 'deepseek'
          ? 'openrouter:deepseek/deepseek-v4.1-flash-1017'
          : 'openrouter:anthropic/claude-haiku-5.5',
      );
      await supplied.extractor.generate(REQUEST);
      expect(sent[0]?.body).toMatchObject(sentTemperature);
      if (judge === 'haiku') expect(sent[0]?.body).not.toHaveProperty('temperature');
    },
  );

  it('gives both stages 2000 output tokens, so that claim extraction is not cut off, and JUDGE_MAX_TOKENS overrides it', async () => {
    const sent = fakeFetch(chatReply());
    const supplied = await loadHybrid(3);
    expect(supplied.settings['max_tokens']).toBe(2000);
    await supplied.extractor.generate(REQUEST);
    expect(sent[0]?.body['max_tokens']).toBe(2000);
    const limited = await loadHybrid(3, { JUDGE_MAX_TOKENS: '700' });
    expect(limited.settings['max_tokens']).toBe(700);
    await limited.extractor.generate(REQUEST);
    expect(sent[1]?.body['max_tokens']).toBe(700);
    // The text model module itself keeps 500.
    const plain = await load();
    expect(plain.settings['max_tokens']).toBe(500);
  });

  it('asks the text model one question for every question and reports 1, 0 or 0.5 with its usage', async () => {
    const sent = fakeFetch(
      answering({
        answers: [
          { name: 'q2', answer: 'idk' },
          { name: 'q1', answer: 'yes' },
        ],
      }),
    );
    const { decisions } = await loadHybrid(3);
    expect(decisions.id).toBe('text-decisions:openrouter:deepseek/deepseek-v4.1-flash-1017');
    await expect(decisions.decide(QUESTIONS)).resolves.toEqual({
      model: 'deepseek/deepseek-v4.1-flash-1017 via DeepInfra',
      answers: [
        { kind: 'yesNo', name: 'q1', probability: 1 },
        { kind: 'yesNo', name: 'q2', probability: 0.5 },
      ],
      usage: { inputTokens: 200, outputTokens: 80, reasoningTokens: 60, cost: 0.0002 },
    });
    expect(sent).toHaveLength(1);
    const request = sent[0]?.body as {
      temperature: number;
      messages: { role: string; content: string }[];
      response_format: { json_schema: { name: string; strict: boolean } };
    };
    expect(request.temperature).toBe(0);
    expect(request.response_format.json_schema).toMatchObject({ name: 'decisions', strict: true });
    expect(request.messages[1]?.content).toContain('{"answer":"Blue."}');
    expect(request.messages[1]?.content).toContain('"text":"Is it green?"');
  });

  it.each([
    ['leaves a question unanswered', { answers: [{ name: 'q1', answer: 'yes' }] }],
    [
      'answers with a boolean, not yes, no or idk',
      {
        answers: [
          { name: 'q1', answer: 'yes' },
          { name: 'q2', answer: false },
        ],
      },
    ],
  ])('refuses a reply that %s', async (_name, content) => {
    fakeFetch(answering(content));
    const { decisions } = await loadHybrid(3);
    await expect(decisions.decide(QUESTIONS)).rejects.toThrow('No answer for q2');
  });

  it('lets TypeSafe decide behind the same extractor, with its own client id', async () => {
    const sent: { url: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        sent.push({ url });
        return new Response(
          JSON.stringify({
            model: 'decision-snapshot',
            answers: { q1: { type: 'noul', noul: 0.8 }, q2: { type: 'noul', noul: 0.3 } },
          }),
        );
      }),
    );
    const supplied = await loadHybrid(4);
    expect(supplied.decisions.id).toBe('typesafe:test-decision');
    expect(supplied.extractor.id).toBe('openrouter:deepseek/deepseek-v4.1-flash-1017');
    expect(supplied.settings).toMatchObject({ temperature: 0, provider: 'deepinfra/fp8' });
    // This module has no fallback: the one with it is another module.
    expect(supplied).not.toHaveProperty('fallback');
    const reply = await supplied.decisions.decide(QUESTIONS);
    expect(reply.answers).toEqual([
      { kind: 'yesNo', name: 'q1', probability: 0.8 },
      { kind: 'yesNo', name: 'q2', probability: 0.3 },
    ]);
    expect(sent.map(({ url }) => url)).toEqual(['https://api.typesafe.ai/v1/systemone']);
  });

  it('adds the extractor as the fallback of the TypeSafe module, and nothing else', async () => {
    const plain = await loadHybrid(4);
    const supplied = await loadHybrid(5);
    expect(supplied.fallback).toBe(supplied.extractor);
    expect(supplied.decisions.id).toBe(plain.decisions.id);
    expect(supplied.settings).toEqual(plain.settings);
    expect(supplied.extractor.id).toBe(plain.extractor.id);
  });
});
