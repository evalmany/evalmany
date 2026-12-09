import { readFileSync } from 'node:fs';
import {
  type DecisionAnswer,
  type DecisionRequest,
  defineEval,
  type EvalCase,
  fromDecisionFunction,
  isInfrastructureError,
  runEval,
} from '@trialkit/core';
import { canonicalJson, sha256Hex } from '@trialkit/core/util';
import OpenAI from 'openai';
import { expect, it } from 'vitest';
import { calibrate, isExtractionCheckError, metricJudge } from '../src/index.js';
import { answerRelevanceV1, faithfulnessV1, toxicityV1 } from '../src/metrics.js';
import { openaiModel } from '../src/openai.js';
import { MeteredResponseError } from '../src/reply.js';
import { typesafeDecisions } from '../src/typesafe.js';
import {
  aCase,
  fakeContext,
  fakeModel,
  judgeData,
  looseMetricJudge,
  type Reply,
  rejection,
} from './helpers.js';

type Key = 'faithfulness@1' | 'answer-relevance@1';
interface Case {
  id: string;
  metric: Key;
  request: string;
  answer: string;
  sources?: string[];
  items: string[];
  probabilities: Record<string, number>;
  value: number;
  pass: boolean;
  itemRule?: string;
}

function spec<T>(file: string): T {
  return JSON.parse(readFileSync(new URL(`../../../spec/${file}`, import.meta.url), 'utf8')) as T;
}
const fixture = spec<{
  cases: Case[];
  blankAnswer: string;
  extractionCheckMessage: string;
  extractionErrors: ({ id: string; redacted?: string } & ReplyObject)[];
  limits: {
    maxItems: number;
    maxItemBytes: number;
    maxReplyBytes: number;
    multibyteCharacter: string;
    escapedCharacter: string;
  };
  http: { extractor: unknown; decisions: unknown };
}>('fixtures/decisions/hybrid.json');
type ReplyObject = Exclude<Reply, string>;
const recipes = spec<
  Record<
    Key,
    {
      version: string;
      extractor?: string;
      threshold: number;
      patterns: { item: string; extraction: string | null; coverage: string | null };
    }
  >
>('judge-templates/hybrid/recipes.v1.json');
const metrics = { 'faithfulness@1': faithfulnessV1, 'answer-relevance@1': answerRelevanceV1 };
const evidence = { request: 'What?', answer: 'Alpha. Beta.' };
const grounded = { ...evidence, sources: ['Alpha. Beta.'] };
const plain = { evalCase: aCase('c', 'unused', 'private label'), output: evidence };
const hash = async (value: unknown) => `sha256:${await sha256Hex(canonicalJson(value))}`;

function answer(name: string, probability: number): DecisionAnswer {
  return { name, kind: 'yesNo', probability };
}

it.each(fixture.cases)('runs $id', async (row) => {
  const recipe = recipes[row.metric];
  const template =
    recipe.extractor === undefined
      ? undefined
      : spec<{ id: string; system: string; schema: unknown }>(
          `generation-templates/${recipe.extractor}.json`,
        );
  const extractor = fakeModel([
    { text: JSON.stringify({ items: row.items }), usage: { inputTokens: 2 } },
  ]);
  const requests: DecisionRequest[] = [];
  const ctx = fakeContext();
  const decisions = fromDecisionFunction('fake:decisions', (request, signal) => {
    expect(signal).toBe(ctx.signal);
    requests.push(request);
    return {
      model: 'decision-snapshot',
      answers: Object.entries(row.probabilities)
        .reverse()
        .map(([name, p]) => answer(name, p)),
      usage: { outputTokens: 3 },
    };
  });
  const judge = looseMetricJudge(metrics[row.metric], {
    hybrid: template === undefined ? { decisions } : { extractor, decisions },
    evidence: () => ({
      request: row.request,
      answer: row.answer,
      sources: row.sources,
      private: 'extra evidence',
    }),
  });
  expect(judge.version).toBe(recipe.version);
  const score = await judge.score({ ...plain, ctx });
  const names = Object.keys(row.probabilities);
  const rows = names.map((name) => {
    const p = row.probabilities[name] as number;
    return {
      name,
      probabilities: { yes: p, no: 1 - p },
      confidence: Math.abs(2 * p - 1),
      passed: p >= 0.8,
    };
  });
  expect(score).toMatchObject({
    value: row.value,
    pass: row.pass,
    data: {
      questions: rows,
      confidence: Math.min(...rows.map((r) => r.confidence)),
    },
  });
  const identity = judgeData(score);
  const templateHash = await hash({
    metric: metrics[row.metric].template,
    ...(template && { extractor: template }),
  });
  const promptHash = await hash(
    template === undefined
      ? { patterns: recipe.patterns }
      : { system: template.system, user: '{{answer}}', patterns: recipe.patterns },
  );
  const settingsHash = await hash({
    mode: 'hybrid',
    evidence: 'fields@1',
    templateHash,
    promptHash,
    recipe,
    ...(template && { extractor: 'fake:judge' }),
    decisions: 'fake:decisions',
  });
  const snapshots = {
    ...(template && { replyModel: 'fake-model-1' }),
    decisionReplyModel: 'decision-snapshot',
  };
  expect(identity).toMatchObject({
    template: recipe.version,
    model: template === undefined ? 'fake:decisions' : 'fake:judge',
    promptSource: 'built-in',
    promptHash,
    templateHash,
    settingsHash: await hash({ settingsHash, ...snapshots }),
    ...snapshots,
  });
  if (row.itemRule !== undefined) expect(requests[0]?.questions[0]?.text).toContain(row.itemRule);
  expect(extractor.requests).toEqual(
    template === undefined
      ? []
      : [
          {
            messages: [
              { role: 'system', content: template.system },
              { role: 'user', content: canonicalJson({ answer: row.answer }) },
            ],
            jsonSchema: { name: template.id, schema: template.schema },
          },
        ],
  );
  expect(extractor.signals).toEqual(template === undefined ? [] : [ctx.signal]);
  expect(requests).toEqual([
    {
      state: {
        answer: row.answer,
        request: row.request,
        ...(row.sources && { sources: row.sources.map((text, i) => ({ id: i + 1, text })) }),
        items: row.items.map((text, i) => ({ id: i + 1, text })),
      },
      questions: names.map((name) => {
        const { extraction, coverage, item } = recipe.patterns;
        if (name === 'extraction') return { name, kind: 'yesNo', text: extraction };
        if (name === 'coverage') return { name, kind: 'yesNo', text: coverage };
        return { name, kind: 'yesNo', text: item.replace('{{number}}', name.slice(1)) };
      }),
    },
  ]);
  for (const item of row.items) expect(JSON.stringify(score.data)).not.toContain(item);
  expect(ctx.usage).toEqual(
    template === undefined ? [{ outputTokens: 3 }] : [{ inputTokens: 2 }, { outputTokens: 3 }],
  );
});

it.each(fixture.extractionErrors)(
  'rejects $id before decisions and keeps usage',
  async ({ id, redacted, ...reply }) => {
    const extractor = fakeModel([{ ...reply, usage: { inputTokens: 5 } }]);
    const decisions = forbiddenDecisions();
    const judge = metricJudge(answerRelevanceV1, { hybrid: { extractor, decisions } });
    const ctx = fakeContext();
    const output = redacted === undefined ? evidence : { ...evidence, answer: redacted };
    const error = await rejection(Promise.resolve(judge.score({ ...plain, output, ctx })));
    expect(error.message, id).toContain('hybrid extraction');
    expect(isInfrastructureError(error)).toBe(true);
    expect(isExtractionCheckError(error)).toBe(false);
    if (redacted !== undefined) {
      expect(error.message).toBe('hybrid extraction reply unreadable: invalid JSON');
      expect(error.cause).toBeUndefined();
    }
    expect(ctx.usage).toEqual([{ inputTokens: 5 }]);
  },
);

function forbiddenDecisions() {
  return fromDecisionFunction('fake:unused', () => {
    expect.unreachable('decision call');
  });
}

it('checks the ports, metric and evidence before provider calls', async () => {
  const extractor = fakeModel([]);
  const decisions = forbiddenDecisions();
  const hybrid = { decisions };
  for (const options of [
    { hybrid, model: extractor },
    { hybrid, decisions },
    { model: extractor, decisions, hybrid },
    {},
  ]) {
    expect(() => looseMetricJudge(faithfulnessV1, options)).toThrow(
      /exactly one|together|model must be/,
    );
  }
  expect(() => looseMetricJudge(toxicityV1, { hybrid })).toThrow('no built-in hybrid recipe');
  for (const key of ['temperature', 'prompt', 'rubric', 'passLabel', 'expectedLabels']) {
    expect(() => looseMetricJudge(faithfulnessV1, { hybrid, [key]: 'override' })).toThrow(key);
  }
  expect(() => looseMetricJudge(faithfulnessV1, { hybrid: { ...hybrid, typo: 1 } })).toThrow(
    'typo',
  );
  expect(() =>
    looseMetricJudge(faithfulnessV1, { hybrid: { extractor: null, decisions } }),
  ).toThrow('hybrid.extractor is not available');
  expect(() => looseMetricJudge(faithfulnessV1, { hybrid: { extractor, decisions } })).toThrow(
    'splits the answer into sentences',
  );
  expect(() => looseMetricJudge(faithfulnessV1, { hybrid: {} })).toThrow('decisions');
  expect(() => looseMetricJudge(answerRelevanceV1, { hybrid: { decisions } })).toThrow(
    'hybrid.extractor must be a ModelClient',
  );
  expect(() =>
    looseMetricJudge(
      { template: { ...faithfulnessV1.template, description: 'different' } },
      { hybrid },
    ),
  ).toThrow('unchanged built-in template');
  const judge = looseMetricJudge(faithfulnessV1, { hybrid });
  for (const [output, field] of [
    [{ request: 'q', sources: [] }, 'answer'],
    [{ request: 'q', answer: '\ud800', sources: [] }, 'answer'],
    [{ request: 'q', answer: 'ok', sources: [7] }, 'sources'],
  ] as const) {
    const error = await rejection(
      Promise.resolve(judge.score({ ...plain, output, ctx: fakeContext() })),
    );
    expect(error.message).toContain(field);
    expect(isInfrastructureError(error)).toBe(false);
  }
  expect(extractor.requests).toEqual([]);
});

it.each([0, -0.1, 1.01, Number.NaN, Number.POSITIVE_INFINITY, '0.5', null])(
  'rejects the threshold %s',
  (threshold) => {
    const decisions = forbiddenDecisions();
    expect(() => looseMetricJudge(faithfulnessV1, { hybrid: { decisions, threshold } })).toThrow(
      'hybrid.threshold must be a number above 0 and at most 1',
    );
    expect(() =>
      looseMetricJudge(answerRelevanceV1, {
        hybrid: { extractor: fakeModel([]), decisions, threshold },
      }),
    ).toThrow('hybrid.threshold');
  },
);

it.each([
  [0.5, true, 0.5],
  [0.5, false, 0.499999],
  [1, true, 1],
  [1, false, 0.999999],
])('passes a sentence of faithfulness at threshold %s as %s', async (threshold, pass, p) => {
  const decisions = fromDecisionFunction('fake:decisions', ({ questions }) => ({
    model: 'decisions',
    answers: questions.map(({ name }) => answer(name, p)),
  }));
  const judge = metricJudge(faithfulnessV1, { hybrid: { decisions, threshold } });
  const score = await judge.score({ ...plain, output: grounded, ctx: fakeContext() });
  expect(score).toMatchObject({ pass, value: pass ? 1 : 0 });
});

it('puts the threshold in the identity, and only when it differs from the default', async () => {
  const identity = async (threshold?: number) =>
    judgeData(
      await metricJudge(faithfulnessV1, {
        hybrid: {
          decisions: fromDecisionFunction('fake:decisions', ({ questions }) => ({
            model: 'decisions',
            answers: questions.map(({ name }) => answer(name, 1)),
          })),
          ...(threshold !== undefined && { threshold }),
        },
      }).score({ ...plain, output: grounded, ctx: fakeContext() }),
    )['settingsHash'];
  const standard = await identity();
  expect(await identity(0.8)).toBe(standard);
  expect(await identity(0.6)).not.toBe(standard);
});

it('splits the answer in code and makes no extractor call for faithfulness', async () => {
  const requests: DecisionRequest[] = [];
  const decisions = fromDecisionFunction('fake:decisions', (request) => {
    requests.push(request);
    return { model: 'decisions', answers: request.questions.map(({ name }) => answer(name, 1)) };
  });
  const judge = metricJudge(faithfulnessV1, { hybrid: { decisions } });
  const score = await judge.score({ ...plain, output: grounded, ctx: fakeContext() });
  expect(requests[0]?.questions.map(({ name }) => name)).toEqual(['q1', 'q2']);
  expect(score).toMatchObject({
    value: 1,
    pass: true,
    reason: 'Hybrid: 2/2 items passed.',
    data: { judge: { template: 'faithfulness-hybrid@1', model: 'fake:decisions' } },
  });
});

it('accepts 40 sentences and refuses 41 as misuse before any call', async () => {
  const decisions = fromDecisionFunction('fake:decisions', ({ questions }) => ({
    model: 'decisions',
    answers: questions.map(({ name }) => answer(name, 1)),
  }));
  const judge = metricJudge(faithfulnessV1, { hybrid: { decisions } });
  const answerOf = (count: number) => Array.from({ length: count }, (_, i) => `S${i}.`).join(' ');
  const ok = await judge.score({
    ...plain,
    output: { ...grounded, answer: answerOf(40) },
    ctx: fakeContext(),
  });
  expect(ok).toMatchObject({ value: 1, pass: true });
  const ctx = fakeContext();
  const error = await rejection(
    Promise.resolve(judge.score({ ...plain, output: { ...grounded, answer: answerOf(41) }, ctx })),
  );
  expect(error.message).toBe(
    'metricJudge: faithfulness@1: evidence.answer must have at most 40 sentences for case c, got 41',
  );
  expect(isInfrastructureError(error)).toBe(false);
  expect(ctx.usage).toEqual([]);
});

it('does not start decisions after the extractor aborts', async () => {
  const abort = new AbortController();
  const cause = new Error('stop now');
  const extractor = fakeModel(() => {
    abort.abort(cause);
    return { json: { items: ['Alpha.'] }, usage: { inputTokens: 2 } };
  });
  const ctx = { ...fakeContext(), signal: abort.signal };
  const judge = metricJudge(answerRelevanceV1, {
    hybrid: { extractor, decisions: forbiddenDecisions() },
  });
  await expect(judge.score({ ...plain, ctx })).rejects.toBe(cause);
  expect(ctx.usage).toEqual([{ inputTokens: 2 }]);
});

it.each(['extractor', 'decisions', 'missing name', 'wrong kind', 'bad number', 'omission'])(
  'classifies %s errors without fallback',
  async (failure) => {
    const extractor = fakeModel(() => {
      if (failure === 'extractor') throw new MeteredResponseError('refused', { inputTokens: 2 });
      return { json: { items: ['Alpha.'] }, usage: { inputTokens: 2 } };
    });
    const requests: DecisionRequest[] = [];
    const decisions = fromDecisionFunction('fake:decisions', (request) => {
      requests.push(request);
      if (failure === 'decisions') throw new MeteredResponseError('refused', { outputTokens: 3 });
      const replies = [
        answer('q1', failure === 'bad number' ? 1.01 : 1),
        answer('extraction', failure === 'omission' ? 0 : 1),
        answer('coverage', 1),
      ];
      if (failure === 'missing name') replies.pop();
      if (failure === 'wrong kind')
        replies[0] = { name: 'q1', kind: 'score', probabilities: [1, 0] };
      return { model: 'snapshot', answers: replies, usage: { outputTokens: 3 } };
    });
    const ctx = fakeContext();
    const judge = metricJudge(answerRelevanceV1, { hybrid: { extractor, decisions } });
    const error = await rejection(Promise.resolve(judge.score({ ...plain, ctx })));
    expect(isInfrastructureError(error)).toBe(true);
    expect(isExtractionCheckError(error)).toBe(failure === 'omission');
    if (failure === 'omission') expect(error.message).toBe(fixture.extractionCheckMessage);
    expect(error.message).toContain(
      failure === 'extractor' || failure === 'omission' ? 'hybrid extraction' : 'hybrid decisions',
    );
    expect(extractor.requests).toHaveLength(1);
    expect(requests).toHaveLength(failure === 'extractor' ? 0 : 1);
    expect(ctx.usage).toEqual(
      failure === 'extractor' ? [{ inputTokens: 2 }] : [{ inputTokens: 2 }, { outputTokens: 3 }],
    );
  },
);

it.each(['extractor', 'decisions', 'stable'])(
  'calibrates varying item counts with %s snapshots',
  async (mode) => {
    const extractor = fakeModel((request) => {
      const { answer: text } = JSON.parse(request.messages[1]?.content ?? '') as { answer: string };
      return {
        model: mode === 'extractor' ? `extractor-${text.length}` : 'extractor',
        json: { items: text.split(' ') },
      };
    });
    const decisions = fromDecisionFunction('fake:decisions', ({ questions }) => ({
      model: mode === 'decisions' ? `decisions-${questions.length}` : 'decisions',
      answers: questions.map(({ name }) => answer(name, 1)),
    }));
    const judge = metricJudge(answerRelevanceV1, { hybrid: { extractor, decisions } });
    const report = calibrate(judge, [
      { evalCase: aCase('one', 'ignored'), output: evidence, label: true },
      { evalCase: aCase('two', 'ignored'), output: { ...grounded, answer: 'Alpha.' }, label: true },
    ]);
    if (mode === 'stable') expect((await report).agreement).toBe(1);
    else await expect(report).rejects.toThrow('judge changed between cases');
  },
);

it('reports a blank answer as evidence misuse, not a second calibration judge', async () => {
  const extractor = fakeModel([{ json: { items: ['Alpha.'] } }]);
  const decisions = fromDecisionFunction('fake:decisions', ({ questions }) => ({
    model: 'decisions',
    answers: questions.map(({ name }) => answer(name, 1)),
  }));
  const judge = metricJudge(answerRelevanceV1, { hybrid: { extractor, decisions } });
  const blank = { ...evidence, answer: fixture.blankAnswer };
  const report = await calibrate(judge, [
    { evalCase: aCase('blank', 'ignored'), output: blank, label: false },
    {
      evalCase: aCase('nonblank', 'ignored'),
      output: { ...grounded, answer: 'Alpha.' },
      label: true,
    },
  ]);
  expect(report.n).toBe(1);
  expect(report.errors).toEqual([
    expect.objectContaining({
      caseId: 'blank',
      message: expect.stringContaining('evidence.answer must be a nonblank string'),
    }),
  ]);
  expect(extractor.requests).toHaveLength(1);
});

it('records hybrid as an ordinary scorer with inferred picker types', async () => {
  const extractor = fakeModel([{ json: { items: ['Alpha.'] } }]);
  const decisions = fromDecisionFunction('fake:decisions', ({ questions }) => ({
    model: 'decisions',
    answers: questions.map(({ name }) => answer(name, name === 'coverage' ? 0 : 1)),
  }));
  const result = await runEval(
    defineEval({
      name: 'hybrid',
      dataset: { cases: [{ id: '1', input: 'What?' }] },
      task: () => 'Alpha.',
      scorers: [
        metricJudge(answerRelevanceV1, {
          hybrid: { extractor, decisions },
          evidence: ({ input }: EvalCase<string, unknown>, output: string) => ({
            request: input,
            answer: output,
          }),
        }),
      ],
    }),
  );
  expect(result.cases[0]?.outcome).toBe('fail');
});

it('ends a trial in a metered infrastructure error when the extraction check of answer relevance fails', async () => {
  const extractor = fakeModel([{ json: { items: ['Alpha.'] }, usage: { inputTokens: 2 } }]);
  const decisions = fromDecisionFunction('fake:decisions', ({ questions }) => ({
    model: 'decisions',
    answers: questions.map(({ name }) => answer(name, name === 'extraction' ? 0 : 1)),
    usage: { outputTokens: 3 },
  }));
  const result = await runEval(
    defineEval({
      name: 'hybrid',
      dataset: { cases: [{ id: '1', input: 'What?' }] },
      task: () => 'Alpha. Beta.',
      scorers: [
        metricJudge(answerRelevanceV1, {
          hybrid: { extractor, decisions },
          evidence: ({ input }: EvalCase<string, unknown>, output: string) => ({
            request: input,
            answer: output,
          }),
        }),
      ],
    }),
  );
  expect(result.cases[0]?.outcome).toBe('error');
  expect(result.cases[0]?.trials[0]?.errorClass).toBe('infrastructure');
  expect(result.summary.usage).toMatchObject({ inputTokens: 2, outputTokens: 3 });
});

it('checks count, item UTF-8 size and both reply byte limits', async () => {
  const { maxItems, maxItemBytes, maxReplyBytes, multibyteCharacter, escapedCharacter } =
    fixture.limits;
  const atItemLimit = multibyteCharacter.repeat(maxItemBytes / 2);
  const items = Array.from({ length: maxItems }, () => atItemLimit);
  const blob = JSON.stringify({ items });
  const text = blob + ' '.repeat(maxReplyBytes - new TextEncoder().encode(blob).length);
  const escaped = Array.from({ length: maxItems }, () => escapedCharacter.repeat(maxItemBytes));
  const decisions = fromDecisionFunction('fake:decisions', ({ questions }) => ({
    model: 'snapshot',
    answers: questions.map(({ name }) => answer(name, 1)),
  }));
  const checked = metricJudge(answerRelevanceV1, {
    hybrid: { extractor: fakeModel([{ text, json: { items } }]), decisions },
  });
  const measured = await checked.score({
    ...plain,
    output: { ...grounded, answer: items.join(' ') },
    ctx: fakeContext(),
  });
  expect(measured).toMatchObject({ value: 1, pass: true });
  for (const [reply, excerpts, message] of [
    [{ text: `${text} `, json: { items } }, items, 'reply text'],
    [{ json: { items: [...items, 'x'] } }, [...items, 'x'], 'items must be an array'],
    [{ json: { items: [`${atItemLimit}x`] } }, [`${atItemLimit}x`], '2048 UTF-8 bytes'],
    [{ json: { items: escaped } }, escaped, 'structured reply exceeds'],
  ] satisfies [ReplyObject, string[], string][]) {
    const judge = metricJudge(answerRelevanceV1, {
      hybrid: { extractor: fakeModel([reply]), decisions: forbiddenDecisions() },
    });
    const error = await rejection(
      Promise.resolve(
        judge.score({
          ...plain,
          output: { ...grounded, answer: excerpts.join(' ') },
          ctx: fakeContext(),
        }),
      ),
    );
    expect(error.message).toContain(message);
    expect(isInfrastructureError(error)).toBe(true);
  }
});

it('runs the OpenAI text and TypeSafe decision adapters over fake HTTP', async () => {
  const order: string[] = [];
  const client = new OpenAI({
    apiKey: 'test',
    maxRetries: 0,
    async fetch(input, init) {
      order.push('extractor');
      expect(String(input)).toMatch(/\/chat\/completions$/);
      const { messages, response_format } = JSON.parse(String(init?.body));
      expect(messages[1]?.content).toBe('{"answer":"Alpha."}');
      expect(response_format).toMatchObject({
        type: 'json_schema',
        json_schema: { name: 'answer-relevance-hybrid-extract', strict: true },
      });
      return Response.json(fixture.http.extractor);
    },
  });
  const decisions = typesafeDecisions({
    apiKey: 'test',
    model: 'decision',
    async fetch(input, init) {
      order.push('decisions');
      expect(String(input)).toMatch(/\/v1\/systemone$/);
      const body = JSON.parse(String(init?.body));
      expect(body.state).toEqual({
        request: 'What?',
        answer: 'Alpha.',
        items: [{ id: 1, text: 'Alpha.' }],
      });
      expect(Object.keys(body.questions)).toEqual(['q1', 'extraction', 'coverage']);
      return Response.json(fixture.http.decisions);
    },
  });
  const extractor = openaiModel({ client, model: 'extractor' });
  const judge = metricJudge(answerRelevanceV1, { hybrid: { extractor, decisions } });
  const ctx = fakeContext();
  const score = await judge.score({ ...plain, output: { ...grounded, answer: 'Alpha.' }, ctx });
  expect(score).toMatchObject({
    value: 1,
    pass: false,
    reason: 'Hybrid: 1/1 items passed. Failed: coverage.',
  });
  expect(order).toEqual(['extractor', 'decisions']);
  expect(ctx.usage).toEqual([
    { inputTokens: 2, outputTokens: 1 },
    { inputTokens: 3, outputTokens: 4 },
  ]);
});
