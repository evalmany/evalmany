import { readFileSync } from 'node:fs';
import {
  defineEval,
  isInfrastructureError,
  type ModelReply,
  type ModelRequest,
  runEval,
  type Scorer,
  type ScoreValue,
  type Span,
} from '@trialkit/core';
import { canonicalJson, sha256Hex } from '@trialkit/core/util';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  calibrate,
  conversationDagJudge,
  type DagJudgeOptions,
  type DagNode,
  type DagPathEntry,
  type DagTurnWindow,
  dagJudge,
} from '../src/index.js';
import { aCase, fakeContext, fakeModel, judgeData as readJudge, rejection } from './helpers.js';

interface RecordedDagJudge {
  graphHash: unknown;
  promptHash: unknown;
  settingsHash: unknown;
  template: unknown;
  templates: unknown;
  window?: unknown;
}

interface Fixture {
  graph: DagNode[];
  input: string;
  output: string;
  taskText: string;
  paths: {
    id: string;
    output: string;
    replies: (Record<string, unknown> & {
      text?: unknown;
      pass?: unknown;
      label?: unknown;
      reason?: unknown;
    })[];
    nodes: string[];
    label: string;
    value: number;
    pass: boolean;
    calls: string[];
  }[];
  badReplies: { node: 'task' | 'judgment' | 'choice'; reply: Record<string, unknown> }[];
  badGraphs: { id: string; graph: DagNode[]; error: string }[];
  conversation: unknown;
  window: DagTurnWindow;
  turnIds: string[];
}
const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/dag.json', import.meta.url), 'utf8'),
) as Fixture;
const good = fixture.paths[1];
if (good === undefined) throw new Error('fixture has no complete path');
const judgeData = (result: ScoreValue) => readJudge(result) as unknown as RecordedDagJudge;
const script = (replies: Record<string, unknown>[]) => fakeModel(replies.map((json) => ({ json })));
const score = (
  judge: Scorer<unknown, unknown>,
  output: unknown = fixture.output,
  ctx = fakeContext(),
) => judge.score({ evalCase: aCase('case', fixture.input), output, ctx });
const data = (result: ScoreValue) =>
  result.data as {
    path: DagPathEntry[];
    label?: string;
    window?: { start: number; end: number; turnIds: string[] };
    delegated?: { data: unknown };
  };
const user = (request: ModelRequest | undefined) => {
  if (request === undefined) throw new Error('model did not receive a request');
  return request.messages[1]?.content ?? '';
};
const evidence = (request: ModelRequest | undefined) =>
  JSON.parse(/<evidence>\n([\s\S]*)\n<\/evidence>/.exec(user(request))?.[1] ?? '') as {
    input: string;
    output: string;
    expected: string;
    path: DagPathEntry[];
  };
const loose = (options: Record<string, unknown>) => dagJudge(options as unknown as DagJudgeOptions);

function headingModel() {
  return fakeModel((request) => {
    const shown = evidence(request);
    const row = fixture.paths.find((candidate) => candidate.output === shown.output);
    if (row === undefined) throw new Error('the prompt has no matching heading output');
    const index = row.calls.indexOf(request.jsonSchema?.name ?? '');
    const reply = row.replies[index];
    if (reply === undefined) throw new Error('the prompt selected an unexpected heading node');
    return { json: reply };
  });
}

function chain(size: number): DagNode[] {
  return Array.from({ length: size }, (_, index) =>
    index === size - 1
      ? { id: `n${index}`, kind: 'verdict', score: 1 }
      : { id: `n${index}`, kind: 'task', question: 'Extract.', next: `n${index + 1}` },
  );
}

function binary(question = 'Is it correct?'): DagNode[] {
  return [
    { id: 'q', kind: 'judgment', question, edges: { true: 'yes', false: 'no' } },
    { id: 'yes', kind: 'verdict', score: 1 },
    { id: 'no', kind: 'verdict', score: 0 },
  ];
}

describe('decision graph shared contract', () => {
  it.each(fixture.paths)(
    'executes only the $id path and records each question, answer and reason',
    async (row) => {
      const model = headingModel();
      const judge = dagJudge({ model, graph: fixture.graph });
      const result = await score(judge, row.output);
      expect(new Set(fixture.paths.map((item) => item.output)).size).toBe(fixture.paths.length);
      expect(row.replies[0]?.text).toBe(row.output.split('\n').join(', '));
      expect([judge.name, judge.version, result.value, result.pass]).toEqual([
        'dag',
        'dag@2:reply2',
        row.value,
        row.pass,
      ]);
      expect(data(result).path.map((entry) => entry.id)).toEqual(row.nodes);
      expect(data(result).label).toBe(row.label);
      for (const [index, entry] of data(result).path.entries()) {
        const node = fixture.graph.find((candidate) => candidate.id === entry.id);
        expect(entry.question).toBe(node?.kind === 'verdict' ? node.id : node?.question);
        expect(entry.answer).toEqual(
          index === row.replies.length
            ? row.value
            : (row.replies[index]?.text ?? row.replies[index]?.pass ?? row.replies[index]?.label),
        );
        expect(entry.reason).toBe(
          index === row.replies.length ? `Fixed score ${row.value}.` : row.replies[index]?.reason,
        );
        expect(result.reason).toContain(entry.reason);
      }
      expect(model.requests.map((request) => request.jsonSchema?.name)).toEqual(row.calls);
      for (const [index, request] of model.requests.entries()) {
        expect(evidence(request)).toEqual({
          input: fixture.input,
          output: row.output,
          expected: '(none)',
          path: data(result).path.slice(0, index),
        });
        expect(request).not.toHaveProperty('temperature');
        expect(request.jsonSchema?.schema).toMatchObject({ additionalProperties: false });
      }
      expect(judgeData(result)).toMatchObject({
        model: model.id,
        template: 'dag@2',
        promptSource: 'built-in',
        threshold: 0.5,
        temperature: null,
      });
      const sorted = [...fixture.graph].sort((a, b) => {
        if (a.id === b.id) return 0;
        return a.id < b.id ? -1 : 1;
      });
      expect(judgeData(result).graphHash).toBe(`sha256:${await sha256Hex(canonicalJson(sorted))}`);
      const templates = [
        'generation-templates/dag-task.v1.json',
        'judge-templates/dag-verdict.v1.json',
        'judge-templates/dag-choice.v1.json',
      ].map(
        (file) =>
          JSON.parse(readFileSync(new URL(`../../../spec/${file}`, import.meta.url), 'utf8')) as {
            id: string;
            version: string;
          },
      );
      expect(judgeData(result).templates).toEqual(
        await Promise.all(
          templates.map(async (template) => ({
            template: `${template.id}@${template.version}`,
            hash: `sha256:${await sha256Hex(canonicalJson(template))}`,
          })),
        ),
      );
    },
  );

  it.each(fixture.badGraphs)('refuses $id before a model call', (row) => {
    const model = script([]);
    expect(() => dagJudge({ model, graph: row.graph })).toThrow(row.error);
    expect(model.requests).toHaveLength(0);
  });

  it.each(fixture.badReplies)(
    'refuses a strict $node reply without calling its child',
    async (row) => {
      const prefixLength = { task: 0, judgment: 1, choice: 2 }[row.node] ?? 0;
      const prefix = good.replies.slice(0, prefixLength);
      const model = script([...prefix, row.reply]);
      const error = await rejection(
        Promise.resolve(score(dagJudge({ model, graph: fixture.graph }))),
      );
      expect(isInfrastructureError(error)).toBe(true);
      expect(model.requests).toHaveLength(prefix.length + 1);
      const trialModel = script([...prefix, row.reply]);
      const report = await runEval(
        defineEval({
          name: 'unreadable DAG reply',
          dataset: { cases: [aCase('case', fixture.input)] },
          task: () => fixture.output,
          scorers: [dagJudge({ model: trialModel, graph: fixture.graph })],
        }),
      );
      expect(report.cases[0]?.outcome).toBe('error');
      expect(report.cases[0]?.reason).toContain('reply unreadable');
      expect(trialModel.requests).toHaveLength(prefix.length + 1);
    },
  );

  it('reads one JSON fence, accepts matching structured output and never caches calls', async () => {
    const model = fakeModel(
      good.replies.map((json) => ({ text: `\ufeff\n\`\`\`json\n${JSON.stringify(json)}\n\`\`\`` })),
    );
    expect((await score(dagJudge({ model, graph: fixture.graph }))).pass).toBe(true);
    const structured = fakeModel(
      good.replies.map((json) => ({ json, text: JSON.stringify(json) })),
    );
    expect((await score(dagJudge({ model: structured, graph: fixture.graph }))).pass).toBe(true);
    const second = script([...good.replies, ...good.replies]);
    const judge = dagJudge({ model: second, graph: fixture.graph });
    await score(judge);
    await score(judge);
    expect(second.requests).toHaveLength(6);
  });

  it.each(['not JSON', '```\n{}\n```', '{"reason":"r","text":"x"} trailing', 'NaN'])(
    'refuses malformed task text %s',
    async (text) => {
      const model = fakeModel([text]);
      expect(
        isInfrastructureError(
          await rejection(Promise.resolve(score(dagJudge({ model, graph: fixture.graph })))),
        ),
      ).toBe(true);
      expect(model.requests).toHaveLength(1);
    },
  );

  it('enforces node and longest-path limits, and accepts shared children and the boundaries', () => {
    const model = script([]);
    expect(() => dagJudge({ model, graph: chain(32) })).not.toThrow();
    expect(() => dagJudge({ model, graph: chain(33) })).toThrow('depth');
    expect(() => dagJudge({ model, graph: chain(129) })).toThrow('128');
    const graph: DagNode[] = [
      {
        id: 'root',
        kind: 'judgment',
        question: 'Choose.',
        labels: Array.from({ length: 127 }, (_, i) => `label${i}`),
        edges: Object.fromEntries(Array.from({ length: 127 }, (_, i) => [`label${i}`, `v${i}`])),
      },
      ...Array.from(
        { length: 127 },
        (_, i): DagNode => ({ id: `v${i}`, kind: 'verdict', score: 1 }),
      ),
    ];
    expect(() => dagJudge({ model, graph })).not.toThrow();
    expect(() => dagJudge({ model, graph: fixture.graph })).not.toThrow();
  });

  it.each([NaN, Infinity, -Infinity, -0.1, 1.1, '1', null])(
    'rejects threshold %s and scores outside the unit interval',
    (value) => {
      const model = script([]);
      expect(() => loose({ model, graph: binary(), threshold: value })).toThrow('threshold');
      expect(() => loose({ model, graph: [{ id: 'v', kind: 'verdict', score: value }] })).toThrow();
    },
  );

  it('validates each option and each node setting at creation', () => {
    const model = script([]);
    for (const [key, value] of Object.entries({
      name: ' ',
      model: {},
      input: false,
      output: 1,
      expected: {},
      temperature: NaN,
      decisions: {},
      typo: true,
    }))
      expect(() => loose({ model, graph: binary(), [key]: value })).toThrow();
    for (const labels of [
      [],
      ['one'],
      ['same', 'same'],
      ['ok', ' '],
      ['ok', '1'],
      ['ok', '\ud800'],
    ])
      expect(() =>
        loose({ model, graph: [{ id: 'q', kind: 'judgment', question: 'Q', labels, edges: {} }] }),
      ).toThrow();
    expect(() =>
      loose({ model, graph: [{ id: 'v', kind: 'verdict', score: 1, scorer: {} }] }),
    ).toThrow('exactly one');
    expect(() =>
      loose({ model, graph: [{ id: 'v', kind: 'verdict', scorer: { name: 'd', version: '1' } }] }),
    ).toThrow('scorer.score');
  });

  it('applies threshold, name, pickers, references and temperature without disclosing unselected data', async () => {
    const model = script([{ reason: 'r', pass: true }]);
    const judge = dagJudge({
      model,
      graph: binary(),
      name: 'selected',
      input: (input: { text: string; private: string }) => input.text,
      output: (output: { answer: string; private: string }) => output.answer,
      expected: (expected: { reference: string; private: string }) => expected.reference,
      temperature: 0,
      threshold: 1,
    });
    const result = await judge.score({
      evalCase: aCase(
        'c',
        { text: 'input', private: 'secret-input' },
        { reference: 'reference', private: 'secret-expected' },
      ),
      output: { answer: 'answer', private: 'secret-output' },
      ctx: fakeContext(),
    });
    expect(judge.name).toBe('selected');
    expect(result.pass).toBe(true);
    expect(evidence(model.requests[0])).toEqual({
      input: 'input',
      output: 'answer',
      expected: 'reference',
      path: [],
    });
    expect(model.requests[0]?.temperature).toBe(0);
    const staticJudge = dagJudge({
      model,
      graph: [{ id: 'v', kind: 'verdict', score: 0.5 }],
      threshold: 0.6,
    });
    expect((await score(staticJudge)).pass).toBe(false);
    const defaults = script([{ reason: 'r', pass: true }]);
    await dagJudge({ model: defaults, graph: binary() }).score({
      evalCase: aCase('c', { z: 2, a: 1 }, { private: 'secret' }),
      output: { z: 4, a: 3 },
      ctx: fakeContext(),
    });
    expect(evidence(defaults.requests[0])).toEqual({
      input: '{"a":1,"z":2}',
      output: '{"a":3,"z":4}',
      expected: '(none)',
      path: [],
    });
    const fixed = script([{ reason: 'r', pass: true }]);
    await score(dagJudge({ model: fixed, graph: binary(), expected: 'fixed' }));
    expect(evidence(fixed.requests[0]).expected).toBe('fixed');
  });

  it('reports bad evidence as error and picker exceptions as quality failures', async () => {
    for (const options of [
      { output: () => undefined },
      { input: () => undefined },
      { expected: () => undefined },
    ]) {
      const model = script([]);
      const judge = dagJudge({ model, graph: binary(), ...options });
      const result = await runEval(
        defineEval({
          name: 'bad evidence',
          dataset: { cases: [aCase('c', 'input', 'reference')] },
          task: () => 'output',
          scorers: [judge],
        }),
      );
      expect(result.cases[0]?.outcome).toBe('error');
      expect(model.requests).toHaveLength(0);
    }
    const model = script([]);
    const result = await runEval(
      defineEval({
        name: 'picker',
        dataset: { cases: [aCase('c', 'input')] },
        task: () => 'output',
        scorers: [
          dagJudge({
            model,
            graph: binary(),
            output: () => {
              throw new Error('bad answer');
            },
          }),
        ],
      }),
    );
    expect(result.cases[0]?.outcome).toBe('fail');
  });

  it('wraps model failures with causes and accounts usage before parsing', async () => {
    const cause = new Error('offline');
    const failed = fakeModel(() => {
      throw cause;
    });
    const error = await rejection(
      Promise.resolve(score(dagJudge({ model: failed, graph: fixture.graph }))),
    );
    expect(isInfrastructureError(error)).toBe(true);
    expect(error.cause).toBe(cause);
    expect(failed.requests).toHaveLength(1);
    const usage = { inputTokens: 7, outputTokens: 2 };
    const model = fakeModel([
      { json: good.replies[0], usage },
      { json: { reason: 'r', pass: 'bad' }, usage },
    ]);
    const ctx = fakeContext();
    await rejection(
      Promise.resolve(score(dagJudge({ model, graph: fixture.graph }), fixture.output, ctx)),
    );
    expect(ctx.usage).toEqual([usage, usage]);
  });

  it('forwards abort and starts no child or delegate after an aborted call', async () => {
    const controller = new AbortController();
    const reason = new Error('stop');
    const model = fakeModel(() => {
      controller.abort(reason);
      return { json: { reason: 'r', pass: true } };
    });
    const ctx = { ...fakeContext(), signal: controller.signal };
    let delegated = false;
    const graph = binary();
    graph[1] = {
      id: 'yes',
      kind: 'verdict',
      scorer: {
        name: 'not after abort',
        version: '1',
        score: () => {
          delegated = true;
          return { value: 1, pass: true };
        },
      },
    };
    expect(
      await rejection(Promise.resolve(score(dagJudge({ model, graph }), fixture.output, ctx))),
    ).toBe(reason);
    expect(model.requests).toHaveLength(1);
    expect(model.signals).toEqual([controller.signal]);
    expect(delegated).toBe(false);
    const pre = script([]);
    await rejection(
      Promise.resolve(score(dagJudge({ model: pre, graph: fixture.graph }), fixture.output, ctx)),
    );
    expect(pre.requests).toHaveLength(0);
  });

  it('delegates original arguments once, preserves the score and snapshots delegate identity', async () => {
    const model = script([]);
    const ctx = fakeContext();
    const evalCase = aCase('c', fixture.input);
    const output = { answer: 'a' };
    const spans: Span[] = [];
    let calls = 0;
    const delegate: Scorer<unknown, unknown> = {
      name: 'delegate',
      version: '1',
      score(args) {
        calls++;
        expect(args).toEqual({ evalCase, output, ctx, spans });
        return {
          value: 0.9,
          pass: false,
          reason: 'Delegate says no.',
          data: { judge: 'not the graph', detail: 4 },
        };
      },
    };
    const judge = dagJudge({
      model,
      graph: [{ id: 'v', kind: 'verdict', scorer: delegate }],
      threshold: 0,
    });
    delegate.version = 'changed';
    const result = await judge.score({ evalCase, output, ctx, spans });
    expect(result).toMatchObject({ value: 0.9, pass: false, reason: 'Delegate says no.' });
    expect(data(result).delegated).toEqual({
      name: 'delegate',
      version: '1',
      data: { judge: 'not the graph', detail: 4 },
    });
    expect(data(result).path).toEqual([
      { id: 'v', kind: 'verdict', question: 'v', answer: 0.9, reason: 'Delegate says no.' },
    ]);
    expect(judgeData(result).template).toBe('dag@2');
    expect(calls).toBe(1);
    expect(model.requests).toHaveLength(0);
  });

  it('keeps invalid delegated scores as errors, and does not invoke an unselected delegate', async () => {
    for (const result of [
      undefined,
      { value: 2, pass: true },
      { value: 1, pass: 'yes' },
      { value: 1, pass: true, data: { bad: Infinity } },
    ]) {
      const delegate: Scorer<unknown, unknown> = {
        name: 'invalid',
        version: '1',
        score: () => result as ScoreValue,
      };
      const judge = dagJudge({
        model: script([]),
        graph: [{ id: 'v', kind: 'verdict', scorer: delegate }],
      });
      const report = await runEval(
        defineEval({
          name: 'invalid delegate',
          dataset: { cases: [aCase('c', 'i')] },
          task: () => 'o',
          scorers: [judge],
        }),
      );
      expect(report.cases[0]?.outcome).toBe('error');
    }
    const graph = binary();
    graph[1] = {
      id: 'yes',
      kind: 'verdict',
      scorer: {
        name: 'not called',
        version: '1',
        score() {
          throw new Error('must not run');
        },
      },
    };
    expect(
      (await score(dagJudge({ model: script([{ reason: 'r', pass: false }]), graph }))).value,
    ).toBe(0);
  });

  it('keeps identity stable across paths and order, and changes it with graph/settings/delegate version', async () => {
    const model = script(fixture.paths.flatMap((row) => row.replies));
    const judge = dagJudge({ model, graph: fixture.graph });
    const identities: RecordedDagJudge[] = [];
    for (const row of fixture.paths) identities.push(judgeData(await score(judge, row.output)));
    expect(new Set(identities.map((value) => value.settingsHash)).size).toBe(1);
    const reordered = await score(
      dagJudge({ model: script(good.replies), graph: [...fixture.graph].reverse() }),
    );
    expect(judgeData(reordered).promptHash).toBe(identities[0]?.promptHash);
    for (const option of [
      { threshold: 0.8 },
      { temperature: 0 },
      {
        graph: fixture.graph.map((node) =>
          node.kind === 'task' ? { ...node, question: 'Different task.' } : node,
        ),
      },
    ]) {
      const changed = await score(
        dagJudge({ model: script(good.replies), graph: fixture.graph, ...option }),
      );
      expect(judgeData(changed).settingsHash).not.toBe(identities[0]?.settingsHash);
    }
    const graph = structuredClone(fixture.graph);
    const snap = dagJudge({ model: script(good.replies), graph });
    if (graph[0]?.kind === 'task') graph[0].question = 'Changed externally.';
    const result = await score(snap);
    expect(judgeData(result).graphHash).toBe(identities[0]?.graphHash);
    for (const version of ['1', '2']) {
      const d = dagJudge({
        model: script([]),
        graph: [
          {
            id: 'v',
            kind: 'verdict',
            scorer: { name: 'd', version, score: () => ({ value: 1, pass: true }) },
          },
        ],
      });
      identities.push(judgeData(await score(d)));
    }
    expect(identities.at(-1)?.settingsHash).not.toBe(identities.at(-2)?.settingsHash);
  });

  it('calibrates different paths as one judge, including label calibration', async () => {
    const model = headingModel();
    const judge = dagJudge({ model, graph: fixture.graph });
    const report = await calibrate(
      judge,
      fixture.paths.map((row) => ({
        evalCase: aCase(row.id, fixture.input),
        output: row.output,
        label: row.pass,
      })),
    );
    expect(report.n).toBe(fixture.paths.length);
    expect(report.errors).toEqual([]);
    expect(report.agreement).toBe(1);
    expect(report.judge?.template).toBe('dag@2');
    expect(
      (
        await calibrate(judge, [
          { evalCase: aCase('label', fixture.input), output: good.output, label: 'complete' },
        ])
      ).agreement,
    ).toBe(1);
  });
});

describe('conversation decision graph', () => {
  it('selects a window, keeps original numbers and hides outside turns and private fields', async () => {
    const model = script([{ reason: 'r', pass: true }]);
    const result = await score(
      conversationDagJudge({ model, graph: binary(), window: fixture.window }),
      fixture.conversation,
    );
    const selected = JSON.parse(evidence(model.requests[0]).output) as {
      turns: { id: string; number: number }[];
    };
    expect(selected.turns.map(({ id, number }) => [id, number])).toEqual([
      ['u2', 3],
      ['a2', 4],
    ]);
    expect(user(model.requests[0])).not.toContain('private turn');
    expect(data(result).window).toEqual({ ...fixture.window, turnIds: fixture.turnIds });
    const all = script([{ reason: 'r', pass: true }]);
    await score(conversationDagJudge({ model: all, graph: binary() }), fixture.conversation);
    expect(JSON.parse(evidence(all.requests[0]).output).turns).toHaveLength(6);
    const picked = script([{ reason: 'r', pass: true }]);
    await score(
      conversationDagJudge({
        model: picked,
        graph: binary(),
        conversation: (output: { conversation: never }) => output.conversation,
        window: { start: 3 },
      }),
      { conversation: fixture.conversation },
    );
    expect(JSON.parse(evidence(picked.requests[0]).output).turns).toHaveLength(4);
    expect(judgeData(result).settingsHash).not.toBe(
      judgeData(
        await score(
          conversationDagJudge({ model: script([{ reason: 'r', pass: true }]), graph: binary() }),
          fixture.conversation,
        ),
      ).settingsHash,
    );
  });

  it('windows default input too, and sends extra case context only through an input picker', async () => {
    for (const input of [
      fixture.conversation,
      { conversation: fixture.conversation, private: 'hidden metadata' },
    ]) {
      const model = script([{ reason: 'r', pass: true }]);
      const judge = conversationDagJudge({ model, graph: binary(), window: fixture.window });
      await judge.score({
        evalCase: aCase('window', input),
        output: fixture.conversation,
        ctx: fakeContext(),
      });
      const shown = evidence(model.requests[0]);
      expect(shown.input).toBe(shown.output);
      expect(user(model.requests[0])).not.toContain('Earlier');
      expect(user(model.requests[0])).not.toContain('Future');
      expect(user(model.requests[0])).not.toContain('hidden metadata');
      expect(JSON.parse(shown.input).turns.map((turn: { id: string }) => turn.id)).toEqual(
        fixture.turnIds,
      );
    }
    const model = script([{ reason: 'r', pass: true }]);
    const input = { conversation: fixture.conversation, task: 'Additional task context.' };
    const judge = conversationDagJudge({
      model,
      graph: binary(),
      window: fixture.window,
      expected: 'Explicit reference.',
      input: (original: typeof input) => {
        expect(original).toBe(input);
        return original.task;
      },
    });
    await judge.score({
      evalCase: aCase('picked', input),
      output: fixture.conversation,
      ctx: fakeContext(),
    });
    expect(evidence(model.requests[0]).input).toBe(input.task);
    expect(evidence(model.requests[0]).expected).toBe('Explicit reference.');
  });

  it('validates the entire conversation and refuses invalid windows before calls', async () => {
    const model = script([]);
    for (const window of [
      { start: 0 },
      { end: NaN },
      { start: 3, end: 2 },
      { start: 1.5 },
      { typo: 1 },
    ])
      expect(() =>
        conversationDagJudge({ model, graph: binary(), window: window as DagTurnWindow }),
      ).toThrow();
    await rejection(
      Promise.resolve(
        score(
          conversationDagJudge({ model, graph: binary(), window: { end: 99 } }),
          fixture.conversation,
        ),
      ),
    );
    const invalid = structuredClone(fixture.conversation) as { turns: Record<string, unknown>[] };
    const last = invalid.turns.at(-1);
    if (last === undefined) throw new Error('fixture has no turns');
    last['role'] = 'unknown';
    await rejection(
      Promise.resolve(
        score(conversationDagJudge({ model, graph: binary(), window: fixture.window }), invalid),
      ),
    );
    expect(model.requests).toHaveLength(0);
  });
});

it('infers the task and picker types without explicit generic arguments', () => {
  const definition = defineEval({
    name: 'inferred graph',
    dataset: { cases: [aCase('c', { text: 'i' })] },
    task: (input) => {
      expectTypeOf(input).toEqualTypeOf<{ text: string }>();
      return { answer: input.text };
    },
    scorers: [
      dagJudge({
        model: script([]),
        graph: [{ id: 'v', kind: 'verdict', score: 1 }],
        output: (output: { answer: string }) => output.answer,
      }),
    ],
  });
  expectTypeOf(definition.task).toBeFunction();
});

it('surfaces the abort reason before the first DAG node without a model-call failure', async () => {
  const controller = new AbortController();
  const reason = new Error('stopped before node');
  controller.abort(reason);
  const model = script([]);
  const ctx = { ...fakeContext(), signal: controller.signal };
  const error = await rejection(
    Promise.resolve(score(dagJudge({ model, graph: fixture.graph }), fixture.output, ctx)),
  );
  expect(error).toBe(reason);
  expect(error.message).not.toContain('model call failed');
  expect(model.requests).toHaveLength(0);
});

it.each([
  { id: 'reported usage', text: '', usage: { inputTokens: 3 }, problem: undefined },
  { id: 'absent usage', text: '', usage: undefined, problem: undefined },
  { id: 'invalid envelope', text: 5, usage: { inputTokens: 3 }, problem: 'text must be a string' },
  { id: 'invalid usage', text: '', usage: {}, problem: 'invalid usage' },
])('checks a late DAG reply before reading its payload: $id', async ({ text, usage, problem }) => {
  const controller = new AbortController();
  const reason = new Error('stopped during the call');
  const ctx = { ...fakeContext(), signal: controller.signal };
  let payloadReads = 0;
  const model = {
    id: 'fake:late',
    async generate() {
      controller.abort(reason);
      return {
        text,
        model: 'snapshot',
        ...(usage !== undefined && { usage }),
        get json(): never {
          payloadReads++;
          throw new Error('payload is unreadable');
        },
      } as ModelReply;
    },
  };
  const result = score(dagJudge({ model, graph: binary() }), fixture.output, ctx);
  const error = await rejection(Promise.resolve(result));
  if (problem === undefined) {
    expect(error).toBe(reason);
  } else {
    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toContain(problem);
  }
  expect(ctx.usage).toEqual(problem === undefined && usage !== undefined ? [usage] : []);
  expect(payloadReads).toBe(0);
});

const boundaryGraph = binary('Correct?');

it('keeps returned DAG window and template descriptors detached from execution', async () => {
  const model = fakeModel(() => ({ json: { pass: true, reason: 'yes' } }));
  const conversation = {
    turns: [
      { id: 'private', role: 'user', content: 'private first turn' },
      { id: 'selected', role: 'assistant', content: 'selected answer' },
    ],
  };
  const judge = conversationDagJudge({ model, graph: boundaryGraph, window: { start: 2, end: 2 } });
  const args = { evalCase: aCase('c', 'q'), output: conversation, ctx: fakeContext() };
  const first = await judge.score(args);
  const identity = judgeData(first);
  const before = structuredClone(identity);
  // Direct score records have these documented identity fields.
  const window = identity['window'] as { start: number };
  const templates = identity['templates'] as { hash: string }[];
  try {
    window.start = 1;
  } catch (error) {
    expect(error).toBeInstanceOf(TypeError);
  }
  try {
    const template = templates[0];
    if (template === undefined) throw new Error('missing DAG template');
    template.hash = 'edited';
  } catch (error) {
    expect(error).toBeInstanceOf(TypeError);
  }
  const second = await judge.score(args);
  expect(model.requests[1]?.messages).toEqual(model.requests[0]?.messages);
  expect(JSON.stringify(model.requests[1])).not.toContain('private first turn');
  expect(judgeData(second)).toEqual(before);
});

it('preserves class-based delegate scores and reads each property once', async () => {
  const reads = { value: 0, pass: 0, reason: 0, data: 0 };
  class DelegateScore {
    get value() {
      reads.value += 1;
      return 0.9;
    }
    get pass() {
      reads.pass += 1;
      return true;
    }
    get reason() {
      reads.reason += 1;
      return 'yes';
    }
    get data() {
      reads.data += 1;
      return { evidence: 'kept' };
    }
  }
  const delegate = { name: 'delegate', version: '1', score: () => new DelegateScore() };
  for (const scorer of [
    delegate,
    dagJudge({
      model: fakeModel([]),
      graph: [{ id: 'v', kind: 'verdict', scorer: delegate }],
    }),
  ]) {
    for (const key of ['value', 'pass', 'reason', 'data'] as const) reads[key] = 0;
    const result = await runEval(
      defineEval({
        name: 'delegate',
        dataset: { cases: [aCase('c', 'q')] },
        task: () => 'a',
        scorers: [scorer],
      }),
    );
    expect(result.cases[0]?.outcome).toBe('pass');
    const recorded = result.cases[0]?.trials[0]?.scores[0];
    expect(recorded).toMatchObject({ value: 0.9, pass: true, reason: 'yes' });
    expect(reads).toEqual({ value: 1, pass: 1, reason: 1, data: 1 });
  }
});

const conversationJson = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/conversation-json.json', import.meta.url), 'utf8'),
) as { placements: string[]; invalid: string[] };

it.each(
  conversationJson.placements.flatMap((placement) =>
    conversationJson.invalid.map((kind) => ({ placement, kind })),
  ),
)('validates canonical JSON in $placement ($kind) before calling', async ({ placement, kind }) => {
  let value: unknown = '\ud800';
  if (kind === 'nan') value = Number.NaN;
  if (kind === 'infinity') value = Infinity;
  if (kind === 'cycle') {
    const cycle: Record<string, unknown> = {};
    cycle['self'] = cycle;
    value = cycle;
  } else if (kind === 'depth') {
    value = null;
    for (let index = 0; index < 501; index += 1) value = [value];
  }
  const assistant = {
    id: 'a',
    role: 'assistant',
    content: 'a',
    availableTools: [
      {
        name: 'f',
        description: 'Read.',
        inputSchema: { minimum: placement === 'hiddenSchema' ? value : 0 },
      },
    ],
    toolCalls: [
      {
        id: 'c',
        name: 'f',
        arguments: { minimum: placement === 'displayedArguments' ? value : 0 },
      },
    ],
  };
  const model = fakeModel(() => ({ json: { pass: true, reason: 'yes' } }));
  const judge = conversationDagJudge({ model, graph: boundaryGraph });
  await expect(
    judge.score({
      evalCase: aCase('c', 'q'),
      output: { turns: [{ id: 'u', role: 'user', content: 'q' }, assistant] },
      ctx: fakeContext(),
    }),
  ).rejects.toBeInstanceOf(TypeError);
  expect(model.requests).toHaveLength(0);
});

const freeText = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/dag-free-text.json', import.meta.url), 'utf8'),
) as { text: string; slots: string[] };

it.each(freeText.slots)('escapes free-text DAG evidence in %s', async (slot) => {
  const model = fakeModel(() => ({ json: { pass: true, reason: 'yes' } }));
  const judge = dagJudge({
    model,
    graph: boundaryGraph,
    ...(slot === 'inputPicker' && { input: () => freeText.text }),
    ...(slot === 'outputPicker' && { output: () => freeText.text }),
    ...(slot === 'expectedPicker' && { expected: () => freeText.text }),
  });
  const result = await judge.score({
    evalCase: aCase(
      'c',
      slot === 'input' ? freeText.text : 'q',
      slot === 'expected' ? freeText.text : 'reference',
    ),
    output: slot === 'output' ? freeText.text : 'a',
    ctx: fakeContext(),
  });
  expect(result.pass).toBe(true);
  const prompt = model.requests[0]?.messages[1]?.content ?? '';
  const shown = JSON.parse(
    prompt.split('<evidence>\n')[1]?.split('\n</evidence>')[0] ?? '',
  ) as Record<string, string>;
  const field = slot.replace('Picker', '');
  expect(shown[field]).toBe(freeText.text);
});

it('refuses invalid structured DAG defaults before calling', async () => {
  const model = fakeModel([]);
  const judge = dagJudge({ model, graph: boundaryGraph });
  await expect(
    judge.score({ evalCase: aCase('c', 'q'), output: { invalid: NaN }, ctx: fakeContext() }),
  ).rejects.toBeInstanceOf(TypeError);
  expect(model.requests).toHaveLength(0);
});
