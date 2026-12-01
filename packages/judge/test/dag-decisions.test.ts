import { readFileSync } from 'node:fs';
import {
  type DecisionAnswer,
  type DecisionReply,
  type DecisionRequest,
  defineEval,
  fromDecisionFunction,
  isInfrastructureError,
  runEval,
  type Scorer,
  type ScoreValue,
  type TokenUsage,
} from '@trialkit/core';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { Conversation } from '../src/conversation.js';
import { DecisionResponseError } from '../src/decision-error.js';
import {
  calibrate,
  conversationDagJudge,
  type DagJudgeOptions,
  type DagNode,
  type DagPathEntry,
  dagJudge,
} from '../src/index.js';
import { aCase, fakeContext, fakeModel, judgeData, rejection } from './helpers.js';

interface DecisionPath {
  id: string;
  output: string;
  answers: DecisionAnswer[];
  nodes: string[];
  selected: (boolean | string)[];
  probabilities: Record<string, number>[];
  confidence: number[];
  value: number;
}
interface Fixture {
  graph: DagNode[];
  input: string;
  output: string;
  paths: { replies: Record<string, unknown>[] }[];
  decisionPaths: DecisionPath[];
  badDecisionReplies: { node: string; reply: DecisionReply | null }[];
  legacyIdentity: Record<string, string>;
  conversation: Conversation;
  window: { start: number; end: number };
  turnIds: string[];
}
const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/dag.json', import.meta.url), 'utf8'),
) as Fixture;
const judgments = () => fixture.graph.filter((node) => node.kind !== 'task');
const usage = { inputTokens: 7, outputTokens: 2, cost: 0.125 };
const complete: DecisionAnswer[] = [
  { kind: 'yesNo', name: 'present', probability: 1 },
  { kind: 'choice', name: 'order', probabilities: { complete: 1, partial: 0, broken: 0 } },
];
const data = (result: ScoreValue) =>
  result.data as { path: DagPathEntry[]; label: string; window?: unknown; delegated?: unknown };
const score = (
  judge: Scorer<unknown, unknown>,
  output: unknown = fixture.output,
  ctx = fakeContext(),
) => judge.score({ evalCase: aCase('case', fixture.input), output, ctx });
const loose = (options: Record<string, unknown>) => dagJudge(options as unknown as DagJudgeOptions);

function decisions(answers: DecisionAnswer[] = complete, id = 'fake:decisions') {
  const requests: DecisionRequest[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const client = fromDecisionFunction(id, (request, signal) => {
    requests.push(request);
    signals.push(signal);
    return {
      model: 'decision-snapshot',
      answers: answers.filter((answer) => answer.name === request.questions[0]?.name),
      usage,
    };
  });
  return { client, requests, signals };
}

function taskModel(text: string) {
  return fakeModel([{ json: { text, reason: 'Read the output.' }, usage }]);
}

function expectDecisionEvidence(requests: DecisionRequest[], path: DagPathEntry[], output: string) {
  for (const request of requests) {
    const entry = path.find((candidate) => candidate.id === request.questions[0]?.name);
    const node = fixture.graph.find((candidate) => candidate.id === entry?.id);
    if (node?.kind !== 'judgment' || entry === undefined)
      throw new Error('missing judgment fixture');
    expect(request.questions).toEqual([
      node.labels === undefined
        ? { kind: 'yesNo', name: node.id, text: node.question }
        : { kind: 'choice', name: node.id, text: node.question, options: node.labels },
    ]);
    expect(request.state).toEqual({
      input: fixture.input,
      output,
      expected: '(none)',
      path: path.slice(0, path.indexOf(entry)),
    });
  }
}

describe.each(['mixed', 'decisions-only'] as const)('DAG decisions: %s', (mode) => {
  it.each(fixture.decisionPaths)(
    'selects $id and records exact probabilities and confidence',
    async (row) => {
      const fake = decisions(row.answers);
      const model = taskModel(row.output.split('\n').join(', '));
      const mixed = mode === 'mixed';
      const judge = dagJudge({
        decisions: fake.client,
        graph: mixed ? fixture.graph : judgments(),
        ...(mixed && { model }),
      });
      const ctx = fakeContext();
      const result = await score(judge, row.output, ctx);
      const path = data(result).path;
      expect(result.value).toBe(row.value);
      expect(result.pass).toBe(row.value >= 0.5);
      expect(path.map((entry) => entry.id)).toEqual(
        row.nodes.filter((id) => mixed || id !== 'extract'),
      );
      const judged = path.filter((entry) => entry.kind === 'judgment');
      expect(judged.map((entry) => entry.answer)).toEqual(row.selected);
      expect(judged.map((entry) => entry.probabilities)).toEqual(row.probabilities);
      expect(judged.map((entry) => entry.confidence)).toEqual(row.confidence);
      expect(judged.map((entry) => entry.reason)).toEqual(
        row.answers.map(() => 'Decision answer.'),
      );
      expect(data(result).label).toBe(String(row.selected.at(-1)));
      for (const entry of path.filter((candidate) => candidate.kind !== 'judgment')) {
        expect(entry).not.toHaveProperty('probabilities');
        expect(entry).not.toHaveProperty('confidence');
      }
      expect(model.requests).toHaveLength(mixed ? 1 : 0);
      expect(fake.requests).toHaveLength(row.answers.length);
      expectDecisionEvidence(fake.requests, path, row.output);
      expect(fake.signals).toEqual(row.answers.map(() => ctx.signal));
      expect(ctx.usage).toEqual(
        Array.from({ length: row.answers.length + (mixed ? 1 : 0) }, () => usage),
      );
      expect(judgeData(result)).toMatchObject({
        decisions: fake.client.id,
        model: mixed ? model.id : fake.client.id,
      });
    },
  );
});

it('validates clients and requires a model for task nodes on every branch at creation', async () => {
  const fake = decisions();
  for (const graph of [
    fixture.graph,
    [
      {
        id: 'present',
        kind: 'judgment',
        question: 'Present?',
        edges: { true: 'one', false: 'extract' },
      },
      { id: 'extract', kind: 'task', question: 'Extract.', next: 'one' },
      { id: 'one', kind: 'verdict', score: 1 },
    ],
  ])
    expect(() => loose({ decisions: fake.client, graph })).toThrow('model');
  for (const client of [
    null,
    {},
    { id: '', decide() {} },
    { id: 1, decide() {} },
    { id: 'bad' },
    { id: 'bad', decide: true },
  ]) {
    expect(() => loose({ decisions: client, graph: judgments() })).toThrow('decisions');
  }
  expect(() => loose({ decisions: fake.client, model: {}, graph: judgments() })).toThrow('model');
  expect(() => loose({ graph: judgments() })).toThrow('model');
  expect(() =>
    loose({ decisions: fake.client, graph: judgments(), decsions: fake.client }),
  ).toThrow('decsions');
  const fixed = await score(
    dagJudge({ decisions: fake.client, graph: [{ id: 'fixed', kind: 'verdict', score: 1 }] }),
  );
  expect(fixed.value).toBe(1);
  expect(fake.requests).toHaveLength(0);
});

it.each([0, 1, 2])('requires a model for a specified DAG temperature: %s', (temperature) => {
  const fake = decisions();
  const graphs: DagNode[][] = [judgments(), [{ id: 'fixed', kind: 'verdict', score: 1 }]];
  for (const create of [dagJudge, conversationDagJudge]) {
    for (const graph of graphs) {
      expect(() => create({ decisions: fake.client, graph, temperature })).toThrow(
        'dagJudge: temperature is only valid with model',
      );
      expect(() => create({ decisions: fake.client, graph, temperature: undefined })).not.toThrow();
    }
  }
  expect(fake.requests).toHaveLength(0);
});

it.each([0, 1, 2])('sends mixed DAG temperature only to model calls: %s', async (temperature) => {
  for (const conversation of [false, true]) {
    const fake = decisions();
    const model = taskModel('Extracted headings.');
    const options = { decisions: fake.client, model, graph: fixture.graph, temperature };
    const judge = conversation ? conversationDagJudge(options) : dagJudge(options);
    const result = await score(judge, conversation ? fixture.conversation : fixture.output);
    expect(result.value).toBe(1);
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]?.temperature).toBe(temperature);
    expect(fake.requests).toHaveLength(2);
    for (const request of fake.requests) expect(request).not.toHaveProperty('temperature');
  }
});

it.each(fixture.badDecisionReplies)(
  'rejects an invalid $node reply before its child and preserves usage',
  async ({ node, reply }) => {
    const requests: DecisionRequest[] = [];
    const client = fromDecisionFunction('fake:invalid', (request) => {
      requests.push(request);
      if (request.questions[0]?.name !== node)
        return { model: 'fake', answers: [complete[0]] as DecisionAnswer[], usage };
      return (reply === null ? null : { ...reply, usage }) as DecisionReply;
    });
    const report = await runEval(
      defineEval({
        name: 'bad DAG decision',
        dataset: { cases: [aCase('case', fixture.input)] },
        task: () => fixture.output,
        scorers: [dagJudge({ decisions: client, graph: judgments() })],
      }),
    );
    expect(report.cases[0]?.outcome).toBe('error');
    expect(requests.map((request) => request.questions[0]?.name)).toEqual(
      node === 'present' ? ['present'] : ['present', 'order'],
    );
    const charged = (node === 'present' ? 0 : 1) + (reply === null ? 0 : 1);
    expect(report.summary.usage.inputTokens ?? 0).toBe(charged * usage.inputTokens);
    expect(report.summary.usage.outputTokens ?? 0).toBe(charged * usage.outputTokens);
  },
);

it.each([NaN, Infinity, -Infinity, -0.1, 1.1, null, '0.5'])(
  'rejects non-probability %s as infrastructure',
  async (probability) => {
    const client = fromDecisionFunction('fake:invalid', () => ({
      model: 'fake',
      answers: [{ kind: 'yesNo', name: 'present', probability }] as DecisionAnswer[],
      usage,
    }));
    const ctx = fakeContext();
    const error = await rejection(
      Promise.resolve(
        score(dagJudge({ decisions: client, graph: judgments() }), fixture.output, ctx),
      ),
    );
    expect(isInfrastructureError(error)).toBe(true);
    expect(ctx.usage).toEqual([usage]);
  },
);

it('wraps client failures, retains refusal usage and rejects invalid usage', async () => {
  const cause = new Error('offline');
  const failed = fromDecisionFunction('fake:failed', () => {
    throw cause;
  });
  const error = await rejection(
    Promise.resolve(score(dagJudge({ decisions: failed, graph: judgments() }))),
  );
  expect(isInfrastructureError(error)).toBe(true);
  expect(error.cause).toBe(cause);
  const ctx = fakeContext();
  const refused = fromDecisionFunction('fake:refused', () => {
    throw new DecisionResponseError(new Error('refused'), usage);
  });
  expect(
    isInfrastructureError(
      await rejection(
        Promise.resolve(
          score(dagJudge({ decisions: refused, graph: judgments() }), fixture.output, ctx),
        ),
      ),
    ),
  ).toBe(true);
  expect(ctx.usage).toEqual([usage]);
  for (const bad of [
    { inputTokens: -1 },
    { cost: NaN },
    { inputTokens: Number.MAX_VALUE, outputTokens: Number.MAX_VALUE },
    'bad',
  ]) {
    const invalid = fromDecisionFunction(
      'fake:usage',
      () => ({ model: 'fake', answers: [complete[0]], usage: bad as TokenUsage }) as DecisionReply,
    );
    const context = fakeContext();
    const problem = await rejection(
      Promise.resolve(
        score(dagJudge({ decisions: invalid, graph: judgments() }), fixture.output, context),
      ),
    );
    expect(isInfrastructureError(problem)).toBe(true);
    expect(problem.message).toContain('invalid usage');
    expect(context.usage).toEqual([]);
  }
});

it.each(['task', 'delegate'])(
  'stops before a %s after abort, counts usage and never starts a pre-aborted call',
  async (child) => {
    const controller = new AbortController();
    const reason = new Error('stop');
    const ctx = { ...fakeContext(), signal: controller.signal };
    const model = fakeModel([]);
    let delegated = false;
    const requests: DecisionRequest[] = [];
    const client = fromDecisionFunction('fake:abort', (request, signal) => {
      requests.push(request);
      expect(signal).toBe(controller.signal);
      controller.abort(reason);
      return { model: 'fake', answers: [complete[0]] as DecisionAnswer[], usage };
    });
    const graph: DagNode[] = [
      {
        id: 'present',
        kind: 'judgment',
        question: 'Present?',
        edges: {
          true: child === 'task' ? 'task' : 'one',
          false: child === 'task' ? 'one' : 'task',
        },
      },
      { id: 'task', kind: 'task', question: 'Must not start.', next: 'one' },
      {
        id: 'one',
        kind: 'verdict',
        scorer: {
          name: 'delegate',
          version: '1',
          score: () => {
            delegated = true;
            return { value: 1, pass: true };
          },
        },
      },
    ];
    const judge = dagJudge({ model, decisions: client, graph });
    expect(await rejection(Promise.resolve(score(judge, fixture.output, ctx)))).toBe(reason);
    expect(ctx.usage).toEqual([usage]);
    expect(model.requests).toHaveLength(0);
    expect(delegated).toBe(false);
    expect(await rejection(Promise.resolve(score(judge, fixture.output, ctx)))).toBe(reason);
    expect(requests).toHaveLength(1);
  },
);

it('forwards abort to an in-flight decision without starting another node', async () => {
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<DecisionReply>();
  const controller = new AbortController();
  const client = fromDecisionFunction('fake:pending', (_request, signal) => {
    signal?.addEventListener('abort', () => pending.reject(new Error('cancelled')), { once: true });
    started.resolve();
    return pending.promise;
  });
  const call = score(dagJudge({ decisions: client, graph: judgments() }), fixture.output, {
    ...fakeContext(),
    signal: controller.signal,
  });
  await started.promise;
  controller.abort();
  expect(isInfrastructureError(await rejection(Promise.resolve(call)))).toBe(true);
});

it('sends only selected evidence and delegates the original arguments without changing its pass rule', async () => {
  const fake = decisions();
  const original = { answer: 'selected', private: 'secret-output' };
  const evalCase = aCase(
    'selected',
    { task: 'task', private: 'secret-input' },
    { reference: 'reference', private: 'secret-expected' },
  );
  const ctx = fakeContext();
  const graph = judgments();
  const one = graph.findIndex((node) => node.id === 'one');
  graph[one] = {
    id: 'one',
    kind: 'verdict',
    scorer: {
      name: 'delegate',
      version: '1',
      score(args) {
        expect(args.output).toBe(original);
        expect(args.evalCase).toBe(evalCase);
        expect(args.ctx).toBe(ctx);
        return { value: 0.9, pass: false, reason: 'Delegate says no.', data: { detail: 1 } };
      },
    },
  };
  const judge = dagJudge({
    decisions: fake.client,
    graph,
    input: (input: typeof evalCase.input) => input.task,
    output: (output: typeof original) => output.answer,
    expected: (expected: { reference: string }) => expected.reference,
    threshold: 0,
  });
  const result = await judge.score({ evalCase, output: original, ctx });
  expect(result).toMatchObject({ value: 0.9, pass: false, reason: 'Delegate says no.' });
  expect(data(result).delegated).toEqual({ name: 'delegate', version: '1', data: { detail: 1 } });
  expect(fake.requests[0]?.state).toEqual({
    input: 'task',
    output: 'selected',
    expected: 'reference',
    path: [],
  });
});

it('preserves legacy identity and binds decision identity to visited nodes', async () => {
  const replies = fixture.paths[1]?.replies;
  if (!replies) throw new Error('missing complete path');
  const model = fakeModel(replies.map((json) => ({ json })));
  const legacy = await score(dagJudge({ model, graph: fixture.graph, decisions: undefined }));
  expect(judgeData(legacy)).toMatchObject(fixture.legacyIdentity);
  expect(judgeData(legacy)).not.toHaveProperty('decisions');
  const records: Record<string, unknown>[] = [];
  for (const id of ['fake:a', 'fake:b']) {
    const fake = decisions(complete, id);
    const judge = dagJudge({ decisions: fake.client, graph: judgments() });
    records.push(judgeData(await score(judge)));
    const report = await calibrate(judge, [
      { evalCase: aCase('case', fixture.input), output: fixture.output, label: true },
    ]);
    expect(report.agreement).toBe(1);
    expect(report.errors).toEqual([]);
    expect(fake.requests).toHaveLength(4);
  }
  expect(records[0]?.['settingsHash']).not.toBe(records[1]?.['settingsHash']);
  expect(records[0]?.['promptHash']).toBe(records[1]?.['promptHash']);
  const mutable = structuredClone(judgments());
  const fake = decisions();
  const judge = dagJudge({ decisions: fake.client, graph: mutable });
  const choice = mutable.find((node) => node.kind === 'judgment' && node.labels !== undefined);
  if (choice?.kind === 'judgment') choice.labels = ['broken', 'partial', 'complete'];
  expect(judgeData(await score(judge))['graphHash']).toBe(records[0]?.['graphHash']);
  expect(fake.requests[1]?.questions[0]).toMatchObject({
    options: ['complete', 'partial', 'broken'],
  });
  const differentPaths = await Promise.all(
    fixture.decisionPaths.map(async (row) =>
      judgeData(
        await score(
          dagJudge({
            model: taskModel('extracted'),
            decisions: decisions(row.answers).client,
            graph: fixture.graph,
          }),
          row.output,
        ),
      ),
    ),
  );
  expect(new Set(differentPaths.map((record) => record['settingsHash'])).size).toBe(2);
  expect(differentPaths[0]?.['settingsHash']).not.toBe(differentPaths[1]?.['settingsHash']);
  expect(new Set(differentPaths.slice(1).map((record) => record['settingsHash'])).size).toBe(1);
});

it.each(['mixed', 'decisions-only'] as const)(
  'calibration detects changed and swapped decision reply models on the same %s path',
  async (mode) => {
    const client = fromDecisionFunction('fake:decisions', (request) => {
      const name = request.questions[0]?.name;
      const state = request.state as { input: string };
      return {
        model:
          (name === 'order' && state.input === 'second') ||
          (name === 'present' && state.input === 'swapped')
            ? 'decision-b'
            : 'decision-a',
        answers: complete.filter((answer) => answer.name === name),
      };
    });
    const model = fakeModel(() => ({ json: { text: 'Extracted.', reason: 'Read.' } }));
    const judge = dagJudge({
      decisions: client,
      graph: mode === 'mixed' ? fixture.graph : judgments(),
      ...(mode === 'mixed' && { model }),
    });
    const run = (input: string) =>
      judge.score({ evalCase: aCase(input, input), output: fixture.output, ctx: fakeContext() });
    const first = judgeData(await run('first'));
    const second = judgeData(await run('second'));
    const swapped = judgeData(await run('swapped'));
    expect(first['decisionReplyModels']).toEqual([
      { node: 'order', model: 'decision-a' },
      { node: 'present', model: 'decision-a' },
    ]);
    expect(second['decisionReplyModels']).toEqual([
      { node: 'order', model: 'decision-b' },
      { node: 'present', model: 'decision-a' },
    ]);
    expect(swapped['decisionReplyModels']).toEqual([
      { node: 'order', model: 'decision-a' },
      { node: 'present', model: 'decision-b' },
    ]);
    expect(first['settingsHash']).not.toBe(second['settingsHash']);
    expect(second['settingsHash']).not.toBe(swapped['settingsHash']);
    if (mode === 'mixed') expect(second['replyModel']).toBe('fake-model-1');
    await expect(
      calibrate(
        judge,
        [
          { evalCase: aCase('second', 'second'), output: fixture.output, label: true },
          { evalCase: aCase('swapped', 'swapped'), output: fixture.output, label: true },
        ],
        { concurrency: 1 },
      ),
    ).rejects.toThrow('settingsHash');
  },
);

it.each(['mixed', 'decisions-only'] as const)(
  'windows conversation evidence for %s decision calls',
  async (mode) => {
    const fake = decisions();
    const mixed = mode === 'mixed';
    const model = taskModel('Selected extraction.');
    const judge = conversationDagJudge({
      decisions: fake.client,
      graph: mixed ? fixture.graph : judgments(),
      window: fixture.window,
      ...(mixed && { model }),
    });
    const result = await judge.score({
      evalCase: aCase('window', { conversation: fixture.conversation, private: 'hidden metadata' }),
      output: fixture.conversation,
      ctx: fakeContext(),
    });
    expect(data(result).window).toEqual({ ...fixture.window, turnIds: fixture.turnIds });
    for (const request of fake.requests) {
      const state = request.state as unknown as {
        input: string;
        output: string;
        path: DagPathEntry[];
      };
      expect(state.input).toBe(state.output);
      expect(
        JSON.parse(state.output).turns.map((turn: { id: string; number: number }) => [
          turn.id,
          turn.number,
        ]),
      ).toEqual([
        ['u2', 3],
        ['a2', 4],
      ]);
      expect(JSON.stringify(state)).not.toMatch(/Earlier|Future|hidden metadata/);
      if (mixed) expect(state.path[0]?.answer).toBe('Selected extraction.');
    }
    expect(model.requests).toHaveLength(mixed ? 1 : 0);
  },
);

it('applies conversation pickers and rejects invalid full conversations or windows before a decision', async () => {
  const fake = decisions();
  const judge = conversationDagJudge({
    decisions: fake.client,
    graph: judgments(),
    window: { start: 3 },
    conversation: (output: { dialogue: Conversation }) => output.dialogue,
    input: (input: { task: string }) => input.task,
    expected: 'reference',
  });
  await judge.score({
    evalCase: aCase('case', { task: 'extra task context' }),
    output: { dialogue: fixture.conversation },
    ctx: fakeContext(),
  });
  const state = fake.requests[0]?.state as { input: string; output: string; expected: string };
  expect([state.input, state.expected, JSON.parse(state.output).turns.length]).toEqual([
    'extra task context',
    'reference',
    4,
  ]);
  const invalid = structuredClone(fixture.conversation) as { turns: { role: string }[] };
  const last = invalid.turns.at(-1);
  if (last) last.role = 'unknown';
  const noCalls = decisions();
  for (const [conversation, window] of [
    [invalid, fixture.window],
    [fixture.conversation, { end: 99 }],
  ] as const) {
    await rejection(
      Promise.resolve(
        score(
          conversationDagJudge({ decisions: noCalls.client, graph: judgments(), window }),
          conversation,
        ),
      ),
    );
  }
  expect(noCalls.requests).toEqual([]);
});

it('infers decisions-only task and picker types without explicit generics', () => {
  const definition = defineEval({
    name: 'inferred decision graph',
    dataset: { cases: [aCase('case', { text: 'input' })] },
    task: (input) => {
      expectTypeOf(input).toEqualTypeOf<{ text: string }>();
      return { answer: input.text };
    },
    scorers: [
      dagJudge({
        decisions: decisions().client,
        graph: judgments(),
        output: (output: { answer: string }) => output.answer,
      }),
    ],
  });
  expectTypeOf(definition.task).toBeFunction();
});
