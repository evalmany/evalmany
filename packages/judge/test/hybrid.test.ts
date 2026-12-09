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
import { calibrate, metricJudge } from '../src/index.js';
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
  mode?: 'claims' | 'sentences';
  verdicts?: string[];
  penalize?: boolean;
}
interface FallbackCase {
  id: string;
  metric: Key;
  mode?: 'claims' | 'sentences';
  decisions: { throws: string } | { omits: string };
  items: string[];
  answers: Record<string, 'yes' | 'no' | 'idk'>;
  probabilities: Record<string, number>;
  verdicts?: string[];
  value: number;
  pass: boolean;
  error: { name: string; message: string };
}

function spec<T>(file: string): T {
  return JSON.parse(readFileSync(new URL(`../../../spec/${file}`, import.meta.url), 'utf8')) as T;
}
const fixture = spec<{
  cases: Case[];
  blankAnswer: string;
  fallback: {
    model: string;
    cases: FallbackCase[];
    replyErrors: ({ id: string; message: string } & ReplyObject)[];
  };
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
      extractor: string;
      fallback: string;
      threshold: number;
      scoreThreshold?: number;
      patterns: { item: string; sentence: string | null; coverage: string | null };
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

const extractorOf = (recipe: { extractor: string }) =>
  spec<{ id: string; system: string; user: string; schema: unknown }>(
    `generation-templates/${recipe.extractor}.json`,
  );

function stateOf(row: Case) {
  return {
    answer: row.answer,
    request: row.request,
    ...(row.sources && { sources: row.sources.map((text, i) => ({ id: i + 1, text })) }),
    items: row.items.map((text, i) => ({ id: i + 1, text })),
  };
}

function questionsOf(row: Pick<Case, 'metric' | 'mode'>, names: string[]) {
  const { item, sentence, coverage } = recipes[row.metric].patterns;
  return names.map((name) => {
    if (name === 'coverage') return { name, kind: 'yesNo', text: coverage };
    const pattern = (row.mode === 'sentences' ? sentence : item) as string;
    return { name, kind: 'yesNo', text: pattern.replace('{{number}}', name.slice(1)) };
  });
}

function rowsOf(row: Case) {
  const { threshold } = recipes[row.metric];
  return Object.entries(row.probabilities).map(([name, p], index) => {
    const verdict = row.verdicts?.[index];
    return {
      name,
      probabilities: { yes: p, no: 1 - p },
      confidence: Math.abs(2 * p - 1),
      passed:
        verdict === undefined
          ? p >= threshold
          : verdict === 'yes' || (verdict === 'idk' && !row.penalize),
      ...(verdict !== undefined && { verdict }),
    };
  });
}

async function expectIdentity(
  row: Case,
  score: Awaited<ReturnType<ReturnType<typeof looseMetricJudge>['score']>>,
  template: ReturnType<typeof extractorOf> | undefined,
) {
  const recipe = recipes[row.metric];
  const templateHash = await hash({
    metric: metrics[row.metric].template,
    ...(template && { extractor: template }),
  });
  const promptHash = await hash({
    ...(template && { system: template.system, user: template.user }),
    patterns: recipe.patterns,
  });
  const settingsHash = await hash({
    mode: 'hybrid',
    evidence: 'fields@1',
    templateHash,
    promptHash,
    recipe: { ...recipe, ...(row.penalize && { penalizeAmbiguousClaims: true }) },
    ...(row.metric === 'faithfulness@1' && { items: row.mode }),
    ...(template && { extractor: 'fake:judge' }),
    decisions: 'fake:decisions',
  });
  const snapshots = {
    ...(template && { replyModel: 'fake-model-1' }),
    ...(Object.keys(row.probabilities).length > 0 && { decisionReplyModel: 'decision-snapshot' }),
  };
  expect(judgeData(score)).toMatchObject({
    template: recipe.version,
    model: template === undefined ? 'fake:decisions' : 'fake:judge',
    promptSource: 'built-in',
    promptHash,
    templateHash,
    settingsHash,
    ...snapshots,
  });
}

it.each(fixture.cases)('runs $id', async (row) => {
  const recipe = recipes[row.metric];
  const template = row.mode === 'sentences' ? undefined : extractorOf(recipe);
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
    hybrid:
      template === undefined
        ? { decisions, items: 'sentences' }
        : {
            extractor,
            decisions,
            ...(row.metric === 'faithfulness@1' && { items: 'claims' }),
            ...(row.penalize && { penalizeAmbiguousClaims: true }),
          },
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
  const rows = rowsOf(row);
  expect(score).toMatchObject({
    value: row.value,
    pass: row.pass,
    data: {
      questions: rows,
      confidence: Math.min(1, ...rows.map((r) => r.confidence)),
    },
  });
  await expectIdentity(row, score, template);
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
  expect(requests).toEqual(
    names.length === 0 ? [] : [{ state: stateOf(row), questions: questionsOf(row, names) }],
  );
  for (const text of row.items) expect(JSON.stringify(score.data)).not.toContain(text);
  expect(ctx.usage).toEqual([
    ...(template ? [{ inputTokens: 2 }] : []),
    ...(names.length > 0 ? [{ outputTokens: 3 }] : []),
  ]);
});

it.each([
  ['answer-relevance@1', answerRelevanceV1],
  ['faithfulness@1', faithfulnessV1],
] as const)(
  'rejects extraction errors of %s before decisions and keeps usage',
  async (key, metric) => {
    for (const { id, redacted, ...reply } of fixture.extractionErrors) {
      if (key === 'faithfulness@1' && id === 'relevance with zero items') continue;
      const extractor = fakeModel([{ ...reply, usage: { inputTokens: 5 } }]);
      const judge = looseMetricJudge(metric, {
        hybrid: {
          extractor,
          decisions: forbiddenDecisions(),
          ...(key === 'faithfulness@1' && { items: 'claims' }),
        },
      });
      const ctx = fakeContext();
      const base = key === 'faithfulness@1' ? grounded : evidence;
      const output = redacted === undefined ? base : { ...base, answer: redacted };
      const error = await rejection(Promise.resolve(judge.score({ ...plain, output, ctx })));
      expect(error.message, id).toContain('hybrid extraction');
      expect(isInfrastructureError(error)).toBe(true);
      if (redacted !== undefined) {
        expect(error.message).toBe('hybrid extraction reply unreadable: invalid JSON');
        expect(error.cause).toBeUndefined();
      }
      expect(ctx.usage).toEqual([{ inputTokens: 5 }]);
    }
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
  const hybrid = { decisions, items: 'sentences' };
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
    looseMetricJudge(faithfulnessV1, { hybrid: { ...hybrid, extractor: null } }),
  ).toThrow('hybrid.extractor is not available');
  expect(() => looseMetricJudge(faithfulnessV1, { hybrid: { ...hybrid, extractor } })).toThrow(
    "items 'sentences' splits the answer into sentences",
  );
  // Sentences are the default: faithfulness takes no extractor, and claims must be asked for.
  expect(looseMetricJudge(faithfulnessV1, { hybrid: { decisions } })).toBeDefined();
  expect(() => looseMetricJudge(faithfulnessV1, { hybrid: { decisions, extractor } })).toThrow(
    "items 'sentences' splits the answer into sentences, so pass items: 'claims' to extract claims",
  );
  expect(() =>
    looseMetricJudge(faithfulnessV1, { hybrid: { decisions, items: 'claims' } }),
  ).toThrow('hybrid.extractor must be a ModelClient');
  expect(() => looseMetricJudge(faithfulnessV1, { hybrid: {} })).toThrow('decisions');
  expect(() => looseMetricJudge(answerRelevanceV1, { hybrid: { decisions } })).toThrow(
    'hybrid.extractor must be a ModelClient',
  );
  for (const items of ['claim', null, 1]) {
    expect(() =>
      looseMetricJudge(faithfulnessV1, { hybrid: { decisions, extractor, items } }),
    ).toThrow("hybrid.items must be 'claims' or 'sentences'");
  }
  expect(() =>
    looseMetricJudge(answerRelevanceV1, { hybrid: { decisions, extractor, items: 'claims' } }),
  ).toThrow('hybrid.items is not available');
  for (const fallback of [
    null,
    {},
    { id: ' ', generate: async () => ({ text: '', model: 'm' }) },
  ]) {
    expect(() => looseMetricJudge(faithfulnessV1, { hybrid: { ...hybrid, fallback } })).toThrow(
      'hybrid.fallback must be a ModelClient with a nonblank Unicode id',
    );
  }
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
    const extractor = fakeModel([]);
    expect(() =>
      looseMetricJudge(faithfulnessV1, { hybrid: { decisions, items: 'sentences', threshold } }),
    ).toThrow('hybrid.threshold must be a number above 0 and at most 1');
    expect(() =>
      looseMetricJudge(answerRelevanceV1, { hybrid: { extractor, decisions, threshold } }),
    ).toThrow('hybrid.threshold');
    expect(() =>
      looseMetricJudge(faithfulnessV1, {
        hybrid: { decisions, extractor, items: 'claims', scoreThreshold: threshold },
      }),
    ).toThrow('hybrid.scoreThreshold must be a number above 0 and at most 1');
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
  const judge = metricJudge(faithfulnessV1, {
    hybrid: { decisions, threshold, items: 'sentences' },
  });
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
          items: 'sentences',
          ...(threshold !== undefined && { threshold }),
        },
      }).score({ ...plain, output: grounded, ctx: fakeContext() }),
    )['settingsHash'];
  const standard = await identity();
  expect(await identity(0.5)).toBe(standard);
  expect(await identity(0.6)).not.toBe(standard);
});

it('splits the answer in code and makes no extractor call for faithfulness', async () => {
  const requests: DecisionRequest[] = [];
  const decisions = fromDecisionFunction('fake:decisions', (request) => {
    requests.push(request);
    return { model: 'decisions', answers: request.questions.map(({ name }) => answer(name, 1)) };
  });
  const judge = metricJudge(faithfulnessV1, { hybrid: { decisions, items: 'sentences' } });
  const score = await judge.score({ ...plain, output: grounded, ctx: fakeContext() });
  expect(requests[0]?.questions.map(({ name }) => name)).toEqual(['q1', 'q2']);
  expect(score).toMatchObject({
    value: 1,
    pass: true,
    reason: 'Hybrid: 2/2 items passed.',
    data: { judge: { template: 'faithfulness-hybrid@1', model: 'fake:decisions' } },
  });
});

it('judges sentences by default, and the default has the identity of items sentences', async () => {
  const requests: DecisionRequest[] = [];
  const decisions = fromDecisionFunction('fake:decisions', (request) => {
    requests.push(request);
    return { model: 'decisions', answers: request.questions.map(({ name }) => answer(name, 1)) };
  });
  const input = { ...plain, output: grounded, ctx: fakeContext() };
  const byDefault = await metricJudge(faithfulnessV1, { hybrid: { decisions } }).score(input);
  const named = await metricJudge(faithfulnessV1, {
    hybrid: { decisions, items: 'sentences' },
  }).score({ ...input, ctx: fakeContext() });
  expect(requests.map((request) => request.questions.length)).toEqual([2, 2]);
  expect(judgeData(byDefault)['settingsHash']).toBe(judgeData(named)['settingsHash']);
  // Claims are another judge: a different identity, and an extractor it must be given.
  const claims = await metricJudge(faithfulnessV1, {
    hybrid: { decisions, extractor: fakeModel([{ json: { items: ['A.'] } }]), items: 'claims' },
  }).score({ ...input, ctx: fakeContext() });
  expect(judgeData(claims)['settingsHash']).not.toBe(judgeData(byDefault)['settingsHash']);
});

it('accepts 40 sentences and refuses 41 as misuse before any call', async () => {
  const decisions = fromDecisionFunction('fake:decisions', ({ questions }) => ({
    model: 'decisions',
    answers: questions.map(({ name }) => answer(name, 1)),
  }));
  const judge = metricJudge(faithfulnessV1, { hybrid: { decisions, items: 'sentences' } });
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

it.each(['extractor', 'decisions', 'missing name', 'wrong kind', 'bad number'])(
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
      const replies = [answer('q1', failure === 'bad number' ? 1.01 : 1), answer('coverage', 1)];
      if (failure === 'missing name') replies.pop();
      if (failure === 'wrong kind')
        replies[0] = { name: 'q1', kind: 'score', probabilities: [1, 0] };
      return { model: 'snapshot', answers: replies, usage: { outputTokens: 3 } };
    });
    const ctx = fakeContext();
    const judge = metricJudge(answerRelevanceV1, { hybrid: { extractor, decisions } });
    const error = await rejection(Promise.resolve(judge.score({ ...plain, ctx })));
    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toContain(
      failure === 'extractor' ? 'hybrid extraction' : 'hybrid decisions',
    );
    expect(extractor.requests).toHaveLength(1);
    expect(requests).toHaveLength(failure === 'extractor' ? 0 : 1);
    expect(ctx.usage).toEqual(
      failure === 'extractor' ? [{ inputTokens: 2 }] : [{ inputTokens: 2 }, { outputTokens: 3 }],
    );
  },
);

it.each(['extractor', 'decisions', 'stable'])(
  'calibrates varying item counts when the %s reply model varies, and keeps it per case',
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
    expect((await report).agreement).toBe(1);
    const scores = await Promise.all(
      ['one', 'two'].map(async (id, index) =>
        judgeData(
          await judge.score({
            evalCase: aCase(id, 'ignored'),
            output: index === 0 ? evidence : { ...grounded, answer: 'Alpha.' },
            ctx: fakeContext(),
          }),
        ),
      ),
    );
    const [first, second] = scores;
    expect(first?.['settingsHash']).toBe(second?.['settingsHash']);
    const changed =
      mode === 'stable' ? [] : [mode === 'extractor' ? 'replyModel' : 'decisionReplyModel'];
    for (const field of ['replyModel', 'decisionReplyModel'])
      expect(first?.[field] === second?.[field]).toBe(!changed.includes(field));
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
      expect(Object.keys(body.questions)).toEqual(['q1', 'coverage']);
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

const yesDecisions = fromDecisionFunction('fake:decisions', ({ questions }) => ({
  model: 'decisions',
  answers: questions.map(({ name }) => answer(name, 1)),
}));

it('takes 40 claims and refuses 41, and takes an empty claim list without a decision call', async () => {
  const claims = (count: number) => Array.from({ length: count }, (_, i) => `Claim ${i}.`);
  const score = async (items: string[], decisions = yesDecisions) =>
    metricJudge(faithfulnessV1, {
      hybrid: { extractor: fakeModel([{ json: { items } }]), decisions, items: 'claims' },
    }).score({ ...plain, output: grounded, ctx: fakeContext() });
  expect(await score(claims(40))).toMatchObject({ value: 1, pass: true });
  const error = await rejection(score(claims(41)));
  expect(error.message).toContain('items must be an array of 0 to 40 strings');
  expect(isInfrastructureError(error)).toBe(true);
  expect(await score([], forbiddenDecisions())).toMatchObject({
    value: 1,
    pass: true,
    reason: 'Hybrid: 0/0 items passed.',
  });
});

it('passes a claims verdict at the score threshold, and refuses it for other items', async () => {
  const decisions = fromDecisionFunction('fake:decisions', ({ questions }) => ({
    model: 'decisions',
    answers: questions.map(({ name }) => answer(name, name === 'q2' ? 0 : 1)),
  }));
  const extractor = fakeModel(() => ({ json: { items: ['A.', 'B.', 'C.', 'D.'] } }));
  const verdict = async (scoreThreshold?: number) =>
    metricJudge(faithfulnessV1, {
      hybrid: {
        extractor,
        decisions,
        items: 'claims',
        ...(scoreThreshold !== undefined && { scoreThreshold }),
      },
    }).score({ ...plain, output: grounded, ctx: fakeContext() });
  expect(await verdict()).toMatchObject({ value: 0.75, pass: true });
  expect(await verdict(0.75)).toMatchObject({ value: 0.75, pass: true });
  expect(await verdict(0.76)).toMatchObject({ value: 0.75, pass: false });
  expect(judgeData(await verdict(0.76))['settingsHash']).not.toBe(
    judgeData(await verdict())['settingsHash'],
  );
  const sentences = metricJudge(faithfulnessV1, {
    hybrid: { decisions, items: 'sentences' },
  });
  expect(await sentences.score({ ...plain, output: grounded, ctx: fakeContext() })).toMatchObject({
    value: 0.5,
    pass: false,
  });
  expect(() =>
    looseMetricJudge(faithfulnessV1, {
      hybrid: { decisions, items: 'sentences', scoreThreshold: 0.5 },
    }),
  ).toThrow("hybrid.scoreThreshold is only for faithfulness with items 'claims'");
  expect(() =>
    looseMetricJudge(answerRelevanceV1, { hybrid: { decisions, extractor, scoreThreshold: 0.5 } }),
  ).toThrow('hybrid.scoreThreshold is only for faithfulness');
});

it('refuses the options of another item rule, and a threshold for claims', () => {
  const extractor = fakeModel([]);
  const claims = { decisions: yesDecisions, extractor, items: 'claims' };
  expect(() => looseMetricJudge(faithfulnessV1, { hybrid: { ...claims, threshold: 0.5 } })).toThrow(
    "hybrid.threshold is not available: items 'claims' decides by a fixed band",
  );
  for (const penalizeAmbiguousClaims of ['yes', 1, null]) {
    expect(() =>
      looseMetricJudge(faithfulnessV1, { hybrid: { ...claims, penalizeAmbiguousClaims } }),
    ).toThrow('hybrid.penalizeAmbiguousClaims must be a boolean');
  }
  for (const hybrid of [
    { decisions: yesDecisions, items: 'sentences', penalizeAmbiguousClaims: true },
    { ...claims, items: undefined },
  ]) {
    const options = { ...hybrid, penalizeAmbiguousClaims: true };
    const metric = hybrid.items === 'sentences' ? faithfulnessV1 : answerRelevanceV1;
    expect(() => looseMetricJudge(metric, { hybrid: options })).toThrow(
      "hybrid.penalizeAmbiguousClaims is only for faithfulness with items 'claims'",
    );
  }
});

function failingDecisions(failure: FallbackCase['decisions']) {
  return fromDecisionFunction('fake:decisions', ({ questions }) => {
    if ('throws' in failure)
      throw new MeteredResponseError(new Error(failure.throws), { outputTokens: 3 });
    return {
      model: 'decisions',
      answers: questions
        .filter(({ name }) => name !== failure.omits)
        .map(({ name }) => answer(name, 1)),
      usage: { outputTokens: 3 },
    };
  });
}

it.each(fixture.fallback.cases)('decides with the fallback when $id', async (row) => {
  const names = Object.keys(row.answers);
  const fallback = fakeModel(
    [
      {
        text: JSON.stringify({
          answers: names.map((name) => ({ name, answer: row.answers[name] })).reverse(),
        }),
        usage: { inputTokens: 4 },
      },
    ],
    'fake:fallback',
  );
  const extractor = fakeModel([{ json: { items: row.items }, usage: { inputTokens: 2 } }]);
  const judge = metricJudge(metrics[row.metric], {
    hybrid: {
      decisions: failingDecisions(row.decisions),
      fallback,
      ...(row.mode === 'sentences'
        ? { items: 'sentences' }
        : { extractor, ...(row.metric === 'faithfulness@1' && { items: 'claims' }) }),
    },
  } as never);
  const ctx = fakeContext();
  const output = row.mode === 'sentences' ? { ...grounded, answer: row.items.join(' ') } : grounded;
  const score = await judge.score({ ...plain, output, ctx });
  const decided = names.map((name, index) => {
    const p = row.probabilities[name] as number;
    const verdict = row.verdicts?.[index];
    return {
      name,
      probabilities: { yes: p, no: 1 - p },
      confidence: Math.abs(2 * p - 1),
      passed: verdict === undefined ? p >= 0.5 : verdict !== 'no',
    };
  });
  expect(score).toMatchObject({
    value: row.value,
    pass: row.pass,
    data: {
      questions: decided,
      fallback: { model: fixture.fallback.model, error: row.error },
      judge: { fallback: 'fake:fallback' },
    },
  });
  expect(judgeData(score)).toMatchObject({ decisionReplyModel: fixture.fallback.model });
  const template = spec<{ id: string; system: string; schema: unknown }>(
    `generation-templates/${recipes[row.metric].fallback}.json`,
  );
  const state = {
    request: evidence.request,
    answer: output.answer,
    ...(row.metric === 'faithfulness@1' && {
      sources: grounded.sources.map((text, i) => ({ id: i + 1, text })),
    }),
    items: row.items.map((text, i) => ({ id: i + 1, text })),
  };
  const questions = questionsOf(row, names).map(({ name, text }) => ({ name, text }));
  expect(fallback.requests).toEqual([
    {
      messages: [
        { role: 'system', content: template.system },
        { role: 'user', content: canonicalJson({ questions, state }) },
      ],
      jsonSchema: { name: template.id, schema: template.schema },
    },
  ]);
  expect(ctx.usage).toEqual([
    ...(row.mode === 'sentences' ? [] : [{ inputTokens: 2 }]),
    { outputTokens: 3 },
    { inputTokens: 4 },
  ]);
});

it('puts the fallback id and prompt in the identity', async () => {
  const identity = async (fallback?: ReturnType<typeof fakeModel>) =>
    judgeData(
      await metricJudge(faithfulnessV1, {
        hybrid: { decisions: yesDecisions, items: 'sentences', ...(fallback && { fallback }) },
      }).score({ ...plain, output: grounded, ctx: fakeContext() }),
    );
  const none = await identity();
  const one = await identity(fakeModel([], 'fake:one'));
  const two = await identity(fakeModel([], 'fake:two'));
  expect(none).not.toHaveProperty('fallback');
  expect(one['fallback']).toBe('fake:one');
  expect(new Set([none['settingsHash'], one['settingsHash'], two['settingsHash']]).size).toBe(3);
  expect(one['promptHash']).not.toBe(none['promptHash']);
});

it.each(fixture.fallback.replyErrors)(
  'ends in an infrastructure error when the fallback reply has $id',
  async ({ id, message, ...reply }) => {
    const fallback = fakeModel([{ ...reply, usage: { inputTokens: 4 } }]);
    const judge = metricJudge(faithfulnessV1, {
      hybrid: { decisions: failingDecisions({ throws: 'boom' }), fallback, items: 'sentences' },
    });
    const ctx = fakeContext();
    const error = await rejection(
      Promise.resolve(judge.score({ ...plain, output: grounded, ctx })),
    );
    expect(error.message, id).toBe(message);
    expect(isInfrastructureError(error)).toBe(true);
    expect(ctx.usage).toEqual([{ outputTokens: 3 }, { inputTokens: 4 }]);
  },
);

it('ends in an infrastructure error when the fallback call fails', async () => {
  const fallback = fakeModel(() => {
    throw new MeteredResponseError(new Error('down'), { inputTokens: 4 });
  });
  const judge = metricJudge(faithfulnessV1, {
    hybrid: { decisions: failingDecisions({ throws: 'boom' }), fallback, items: 'sentences' },
  });
  const error = await rejection(
    Promise.resolve(judge.score({ ...plain, output: grounded, ctx: fakeContext() })),
  );
  expect(error.message).toBe('hybrid fallback model call failed: down');
  expect(isInfrastructureError(error)).toBe(true);
});

it('never falls back for misuse, an aborted trial or a decision client that works', async () => {
  const fallback = fakeModel([]);
  const ok = metricJudge(faithfulnessV1, {
    hybrid: { decisions: yesDecisions, fallback, items: 'sentences' },
  });
  await ok.score({ ...plain, output: grounded, ctx: fakeContext() });
  const blank = await rejection(
    Promise.resolve(
      metricJudge(faithfulnessV1, {
        hybrid: { decisions: failingDecisions({ throws: 'boom' }), fallback, items: 'sentences' },
      }).score({
        ...plain,
        output: { ...grounded, answer: fixture.blankAnswer },
        ctx: fakeContext(),
      }),
    ),
  );
  expect(isInfrastructureError(blank)).toBe(false);
  const abort = new AbortController();
  const cause = new Error('stop now');
  const aborting = fromDecisionFunction('fake:decisions', () => {
    abort.abort(cause);
    throw new Error('late failure');
  });
  const ctx = { ...fakeContext(), signal: abort.signal };
  await expect(
    metricJudge(faithfulnessV1, {
      hybrid: { decisions: aborting, fallback, items: 'sentences' },
    }).score({ ...plain, output: grounded, ctx }),
  ).rejects.toBe(cause);
  expect(fallback.requests).toEqual([]);
});

it('calibrates a run that mixes a decided case, a fallback case and a case with no claim', async () => {
  const extractor = fakeModel((request) => {
    const { answer: text } = JSON.parse(request.messages[1]?.content ?? '') as { answer: string };
    return { json: { items: text === 'None.' ? [] : [text] } };
  });
  const decisions = fromDecisionFunction('fake:decisions', ({ questions, state }) => {
    if ((state as { answer: string }).answer === 'Down.') throw new Error('boom');
    return { model: 'decisions', answers: questions.map(({ name }) => answer(name, 1)) };
  });
  const fallback = fakeModel(() => ({
    model: 'fallback-snapshot',
    text: JSON.stringify({ answers: [{ name: 'q1', answer: 'yes' }] }),
  }));
  const judge = metricJudge(faithfulnessV1, {
    hybrid: { extractor, decisions, fallback, items: 'claims' },
  });
  const labeled = ['Up.', 'Down.', 'None.'].map((text, index) => ({
    evalCase: aCase(`case-${index}`, 'ignored'),
    output: { ...grounded, answer: text },
    label: true,
  }));
  const report = await calibrate(judge, labeled);
  expect(report).toMatchObject({ n: 3, agreement: 1, errors: [] });
  const models = await Promise.all(
    labeled.map(async ({ evalCase, output }) => {
      const { decisionReplyModel } = judgeData(
        await judge.score({ evalCase, output, ctx: fakeContext() }),
      );
      return decisionReplyModel;
    }),
  );
  expect(models).toEqual(['decisions', 'fallback-snapshot', undefined]);
});
