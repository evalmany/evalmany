import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import {
  caseId,
  counts,
  ifevalCandidates,
  ifevalCase,
  ifevalPrompts,
  type Prompt,
  RESPONSES_FILE,
  type Response,
  responsesOf,
  verifiablePrompts,
} from '../../real/ifeval.ts';
import {
  DEFAULT_MODELS,
  generate,
  generateOptions,
  requestBody,
} from '../../real/ifeval-generate.ts';

const prompt = (key: number): Prompt => ({
  key,
  prompt: `Write note ${key}. Do not use any commas.`,
  instructions: [{ id: 'punctuation:no_comma', kwargs: {} }],
});
const answer = (key: number, model: string, response: string, finishReason = 'stop'): Response => ({
  key,
  model,
  response,
  finishReason,
});

describe('IFEval prompts and responses', () => {
  it('reads prompts and keeps only those that the port verifies', () => {
    const lines = [
      { key: 1, prompt: 'a', instruction_id_list: ['punctuation:no_comma'], kwargs: [{}] },
      {
        key: 2,
        prompt: 'b',
        instruction_id_list: ['language:response_language'],
        kwargs: [{ language: 'fr' }],
      },
      {
        key: 3,
        prompt: 'c',
        instruction_id_list: ['punctuation:no_comma', 'startend:quotation'],
        kwargs: [{}, {}],
      },
    ];
    const prompts = ifevalPrompts(lines.map((line) => JSON.stringify(line)).join('\n'));
    expect(verifiablePrompts(prompts).map(({ key }) => key)).toEqual([1, 3]);
  });

  it('refuses a prompt whose instructions and arguments differ in number', () => {
    const line = JSON.stringify({
      key: 1,
      prompt: 'a',
      instruction_id_list: ['punctuation:no_comma'],
      kwargs: [],
    });
    expect(() => ifevalPrompts(line)).toThrow('same nonzero length');
  });

  it('refuses a model that answered a prompt twice', () => {
    const line = JSON.stringify(answer(1, 'm', 'x'));
    expect(() => responsesOf(`${line}\n${line}`, 'file')).toThrow('answered the prompt 1 twice');
  });

  it('labels a response by the strict and loose verifiers, and drops what they disagree on', () => {
    const candidates = ifevalCandidates(
      [prompt(1), prompt(2), prompt(3), prompt(4)],
      [
        answer(1, 'm', 'Clean text without a comma.'),
        answer(2, 'm', 'First line\nA line, with a comma\nLast line'),
        // Strict refuses (comma in line 1), loose accepts once the first line is removed.
        answer(3, 'm', 'Sure, here it is:\nNo commas follow.'),
        answer(4, 'm', 'Cut text without a comma', 'length'),
        answer(9, 'm', 'A response for a prompt that is not there.'),
      ],
    );
    expect(candidates.map(({ id, label }) => [id, label])).toEqual([
      [caseId(1, 'm'), 'pass'],
      [caseId(2, 'm'), 'fail'],
    ]);
  });

  it('puts every response to a prompt in one group and records the model and the failures', () => {
    const [candidate] = ifevalCandidates([prompt(7)], [answer(7, 'deepseek/x-1', 'one, two')]);
    if (candidate === undefined) throw new Error('expected a candidate');
    expect(candidate.group).toBe('7');
    const made = ifevalCase(candidate.value, 'holdout');
    expect(made.label).toBe(false);
    expect(made.evalCase.id).toBe('ifeval-7-deepseek-x-1');
    expect(made.evalCase.metadata).toMatchObject({
      dataset: 'ifeval',
      group: '7',
      model: 'deepseek/x-1',
      failed: 'punctuation:no_comma',
    });
    expect(made.output).toEqual({ answer: 'one, two' });
  });
});

describe('the counts of the instruction-following fixture', () => {
  const pool = (passing: number, failing: number) => {
    const prompts = Array.from({ length: passing + failing }, (_, index) => prompt(index + 1));
    const responses = prompts.map(({ key }) =>
      answer(key, 'm', key <= passing ? 'No commas here.' : 'A comma, here.'),
    );
    return ifevalCandidates(prompts, responses);
  };

  it('takes the counts of the plan when both labels can fill them', () => {
    expect(counts(pool(400, 400))).toEqual({
      development: { pass: 30, fail: 30 },
      holdout: { pass: 150, fail: 150 },
    });
  });

  it('takes the most that the scarcer label allows, a fifth of it in development', () => {
    const found = counts(pool(400, 100));
    expect(found.holdout.pass).toBe(found.holdout.fail);
    expect(found.holdout.fail).toBeGreaterThan(60);
    expect(found.holdout.fail + found.development.fail).toBeLessThanOrEqual(100);
    expect(found.development.fail).toBe(Math.max(10, Math.floor(found.holdout.fail / 5)));
  });

  it('says that a weaker model is needed when 10 failing responses are not there', () => {
    expect(() => counts(pool(400, 9))).toThrow(RangeError);
    expect(() => counts(pool(400, 9))).toThrow('from a weaker model');
  });
});

describe('ifeval-generate options', () => {
  it('refuses to run under CI, also with --paid', () => {
    expect(() => generateOptions(['--paid'], { CI: 'true' })).toThrow('refuses to run under CI');
    expect(() => generateOptions([], { CI: '1' })).toThrow('refuses to run under CI');
  });

  it('refuses to run without --paid', () => {
    expect(() => generateOptions([], {})).toThrow('needs --paid');
    expect(() => generateOptions(['--limit', '5'], { CI: '' })).toThrow('needs --paid');
  });

  it('accepts a CI variable that says no', () => {
    expect(generateOptions(['--paid'], { CI: 'false' }).models).toBe(DEFAULT_MODELS);
    expect(generateOptions(['--paid'], { CI: '0' }).concurrency).toBe(4);
  });

  it('names an option that it does not know and a value that is out of range', () => {
    expect(() => generateOptions(['--paid', '--models', 'x'], {})).toThrow(
      'Unknown option "--models"',
    );
    expect(() => generateOptions(['--paid', '--concurrency', '99'], {})).toThrow(
      '--concurrency must be an integer from 1 to 16, got "99"',
    );
    expect(() => generateOptions(['--paid', '--model'], {})).toThrow('--model needs a value');
    expect(() => generateOptions(['--paid', '--model', 'a', '--model', 'a'], {})).toThrow('twice');
  });

  it('lets a model of the plan keep its provider and a new model take one', () => {
    const { models } = generateOptions(
      ['--paid', '--model', 'anthropic/claude-haiku-5.5', '--model', 'meta/small@some/fp8'],
      {},
    );
    expect(models).toEqual([
      { id: 'anthropic/claude-haiku-5.5', provider: 'anthropic', temperature: undefined },
      { id: 'meta/small', provider: 'some/fp8', temperature: undefined },
    ]);
  });

  it('sends reasoning off and the provider pin, and a temperature only to the model that lists one', () => {
    const [deepseek, haiku] = DEFAULT_MODELS;
    if (deepseek === undefined || haiku === undefined) throw new Error('expected two models');
    expect(requestBody(deepseek, 'p')).toMatchObject({
      reasoning: { effort: 'none' },
      temperature: 0,
      provider: { order: ['deepinfra/fp8'], allow_fallbacks: false, require_parameters: true },
    });
    const body = requestBody(haiku, 'p');
    expect(body).not.toHaveProperty('temperature');
    expect(body).toMatchObject({
      reasoning: { effort: 'none' },
      provider: { order: ['anthropic'] },
    });
  });
});

describe('ifeval-generate', () => {
  const reply = (text: string, finish = 'stop') =>
    new Response(
      JSON.stringify({
        model: 'reply-model',
        provider: 'host',
        choices: [{ message: { content: text }, finish_reason: finish }],
        usage: { cost: 0.001 },
      }),
    );

  async function folder() {
    const cache = await mkdtemp(join(tmpdir(), 'ifeval-generate-'));
    return { cache, file: join(cache, RESPONSES_FILE) };
  }

  interface Sent {
    model: string;
    messages: { content: string }[];
  }
  /** The body that the command sent: the JSON that its own `requestBody` made. */
  const sent = (init: RequestInit | undefined): Sent => JSON.parse(String(init?.body));

  const deps = (fetchLike: typeof fetch, waits: number[] = []) => ({
    fetch: fetchLike,
    key: 'key-for-test',
    sleep: async (ms: number) => {
      waits.push(ms);
    },
    log: () => undefined,
  });

  it('writes one line for each prompt and model, in the order of keys and models', async () => {
    const { cache, file } = await folder();
    const options = generateOptions(['--paid', '--cache', cache, '--concurrency', '3'], {});
    const seen: Sent[] = [];
    const summary = await generate(
      options,
      [prompt(2), prompt(1)],
      deps(async (_url, init) => {
        const body = sent(init);
        seen.push(body);
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer key-for-test');
        return reply(`reply to ${body.messages[0]?.content}`);
      }),
    );
    expect(summary).toMatchObject({ made: 4, kept: 0, cost: expect.closeTo(0.004, 6) });
    expect(seen).toHaveLength(4);
    const lines = (await readFile(file, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(lines.map(({ key, model }) => [key, model])).toEqual([
      [1, 'anthropic/claude-haiku-5.5'],
      [1, 'deepseek/deepseek-v4.1-flash-1017'],
      [2, 'anthropic/claude-haiku-5.5'],
      [2, 'deepseek/deepseek-v4.1-flash-1017'],
    ]);
    expect(lines[0]).toMatchObject({
      finishReason: 'stop',
      replyModel: 'reply-model',
      provider: 'host',
    });
  });

  it('asks only for what the file lacks, so a second run costs nothing', async () => {
    const { cache, file } = await folder();
    await mkdir(join(cache, 'ifeval'), { recursive: true });
    await writeFile(
      file,
      `${JSON.stringify({ key: 1, model: 'anthropic/claude-haiku-5.5', response: 'old', finishReason: 'stop' })}\n`,
    );
    const asked: string[] = [];
    const options = generateOptions(['--paid', '--cache', cache], {});
    const run = () =>
      generate(
        options,
        [prompt(1)],
        deps(async (_url, init) => {
          asked.push(sent(init).model);
          return reply('new');
        }),
      );
    expect(await run()).toMatchObject({ made: 1, kept: 1 });
    expect(asked).toEqual(['deepseek/deepseek-v4.1-flash-1017']);
    expect(await run()).toMatchObject({ made: 0, kept: 2 });
    expect(asked).toHaveLength(1);
    const kept = await readFile(file, 'utf8');
    expect(kept).toContain('"response":"old"');
  });

  it('retries a 500 after a pause and stops at a 401 without a retry', async () => {
    const { cache } = await folder();
    const waits: number[] = [];
    let calls = 0;
    const one = generateOptions(['--paid', '--cache', cache, '--model', 'x/y'], {});
    await generate(
      one,
      [prompt(1)],
      deps(async () => {
        calls += 1;
        return calls === 1 ? new Response('busy', { status: 500 }) : reply('ok');
      }, waits),
    );
    expect(waits).toEqual([1000]);
    const other = await folder();
    let attempts = 0;
    await expect(
      generate(
        generateOptions(['--paid', '--cache', other.cache, '--model', 'x/y'], {}),
        [prompt(1)],
        deps(async () => {
          attempts += 1;
          return new Response('no key', { status: 401 });
        }, waits),
      ),
    ).rejects.toThrow('OpenRouter answered 401: no key');
    expect(attempts).toBe(1);
  });

  it.each([
    ['a reply without text', () => reply('  ')],
    ['a reply that is no JSON', () => new Response('<html>', { status: 200 })],
    [
      'a response whose body cannot be read',
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new Error('socket reset'));
            },
          }),
        ),
    ],
  ])('stops at %s without a retry, and names the request once', async (_what, respond) => {
    const { cache } = await folder();
    const waits: number[] = [];
    let attempts = 0;
    const error = await generate(
      generateOptions(['--paid', '--cache', cache, '--model', 'x/y'], {}),
      [prompt(1)],
      deps(async () => {
        attempts += 1;
        return respond();
      }, waits),
    ).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message.split('x/y on prompt 1').length).toBe(2);
    expect(attempts).toBe(1);
    expect(waits).toEqual([]);
  });

  it('never has more requests open than the concurrency allows', async () => {
    const { cache } = await folder();
    let open = 0;
    let most = 0;
    await generate(
      generateOptions(['--paid', '--cache', cache, '--concurrency', '2', '--model', 'x/y'], {}),
      Array.from({ length: 8 }, (_, index) => prompt(index + 1)),
      deps(async () => {
        open += 1;
        most = Math.max(most, open);
        await tick();
        open -= 1;
        return reply('ok');
      }),
    );
    expect(most).toBe(2);
  });

  it('waits for the requests in flight when one fails, and leaves the file sorted and complete', async () => {
    const { cache, file } = await folder();
    await mkdir(join(cache, 'ifeval'), { recursive: true });
    const old = { key: 9, model: 'x/y', response: 'old', finishReason: 'stop' };
    await writeFile(file, `${JSON.stringify(old)}\n`);
    const late = Promise.withResolvers<void>();
    const lateStarted = Promise.withResolvers<void>();
    const run = generate(
      generateOptions(['--paid', '--cache', cache, '--concurrency', '2', '--model', 'x/y'], {}),
      [prompt(1), prompt(2)],
      deps(async (_url, init) => {
        if (sent(init).messages[0]?.content === prompt(1).prompt) {
          return new Response('no key', { status: 401 });
        }
        lateStarted.resolve();
        await late.promise;
        return reply('late');
      }),
    );
    let settled = false;
    const outcome = run
      .then(
        () => undefined,
        (failure: unknown) => failure,
      )
      .finally(() => {
        settled = true;
      });
    await lateStarted.promise;
    for (let turn = 0; turn < 3; turn += 1) await tick();
    expect(settled).toBe(false);
    late.resolve();
    const error = await outcome;
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain('OpenRouter answered 401: no key');
    const lines = (await readFile(file, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(lines.map(({ key, response }) => [key, response])).toEqual([
      [2, 'late'],
      [9, 'old'],
    ]);
    expect(await readdir(join(cache, 'ifeval'))).toEqual(['responses.jsonl']);
  });

  it('raises every error when several requests fail', async () => {
    const { cache } = await folder();
    const error = await generate(
      generateOptions(['--paid', '--cache', cache, '--concurrency', '2', '--model', 'x/y'], {}),
      [prompt(1), prompt(2)],
      deps(async (_url, init) =>
        sent(init).messages[0]?.content === prompt(1).prompt
          ? new Response('no key', { status: 401 })
          : new Response('bad request', { status: 400 }),
      ),
    ).catch((caught: unknown) => caught);
    if (!(error instanceof AggregateError)) throw new Error('expected an AggregateError');
    expect(error.message).toContain('OpenRouter answered 401: no key');
    expect(error.message).toContain('2 requests failed in all');
    expect(error.errors.map(String)).toEqual([
      expect.stringContaining('OpenRouter answered 401: no key'),
      expect.stringContaining('OpenRouter answered 400: bad request'),
    ]);
  });

  it('names the failure that happened first, not the one of the first worker', async () => {
    const { cache } = await folder();
    const secondAsked = Promise.withResolvers<void>();
    const error = await generate(
      generateOptions(['--paid', '--cache', cache, '--concurrency', '2', '--model', 'x/y'], {}),
      [prompt(1), prompt(2)],
      deps(async (_url, init) => {
        if (sent(init).messages[0]?.content !== prompt(1).prompt) {
          secondAsked.resolve();
          return new Response('no key', { status: 401 });
        }
        // The first worker answers last: one macrotask after the second request, by which time
        // the second worker has read its reply and recorded its error (microtasks only).
        await secondAsked.promise;
        await new Promise((resolve) => setImmediate(resolve));
        return new Response('bad request', { status: 400 });
      }),
    ).catch((caught: unknown) => caught);
    if (!(error instanceof AggregateError)) throw new Error('expected an AggregateError');
    expect(error.message).toContain('OpenRouter answered 401: no key');
    expect(error.errors.map(String)).toEqual([
      expect.stringContaining('OpenRouter answered 401: no key'),
      expect.stringContaining('OpenRouter answered 400: bad request'),
    ]);
  });

  it('stops before any request when the responses file exists and cannot be read', async () => {
    const { cache, file } = await folder();
    await mkdir(file, { recursive: true });
    let requests = 0;
    await expect(
      generate(
        generateOptions(['--paid', '--cache', cache, '--model', 'x/y'], {}),
        [prompt(1)],
        deps(async () => {
          requests += 1;
          return reply('ok');
        }),
      ),
    ).rejects.toMatchObject({ code: 'EISDIR' });
    expect(requests).toBe(0);
  });
});
