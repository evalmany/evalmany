import { readFileSync } from 'node:fs';
import { defineEval, type EvalDefinition, runEval, type Span } from '@trialkit/core';
import { canonicalJson } from '@trialkit/core/util';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  type Conversation,
  type McpCall,
  type McpEvidence,
  type McpServer,
  type McpSpanValues,
  mcpEvidence,
  mcpEvidenceOf,
  metricJudge,
} from '../src/index.js';
import { mcpTaskCompletionV1, mcpTurnUseV1, mcpUseV1 } from '../src/metrics.js';
import { aCase, fakeContext, fakeModel, looseMetricJudge, verdictText } from './helpers.js';

interface Invalid {
  why: string;
  path: (string | number)[];
  value?: unknown;
  remove?: boolean;
  reason: string;
}
interface Recipe {
  metric: 'mcp-use' | 'mcp-turn-use' | 'mcp-task-completion';
  why: string;
  evidence: Record<string, unknown> & { mcp: McpEvidence; target?: string };
  label: boolean;
  rationale: string;
}
interface ArgumentOverride {
  why: string;
  spanId: string;
  arguments: string;
  expectedArguments?: Record<string, unknown>;
  error?: string;
}
interface Fixture {
  servers: McpServer[];
  calls: McpCall[];
  conversation: Conversation;
  spans: Span[];
  values: Record<string, McpSpanValues>;
  projected: McpEvidence;
  argumentOverrides: ArgumentOverride[];
  invalid: Invalid[];
  recipes: Recipe[];
}
const fixture: Fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/mcp.json', import.meta.url), 'utf8'),
);
const metrics = {
  'mcp-use': mcpUseV1,
  'mcp-turn-use': mcpTurnUseV1,
  'mcp-task-completion': mcpTaskCompletionV1,
};
const base = () => structuredClone({ servers: fixture.servers, calls: fixture.calls });

function edited(row: Invalid): McpEvidence {
  const value = base();
  let parent: object = value;
  for (const key of row.path.slice(0, -1)) parent = Reflect.get(parent, key);
  const last = row.path.at(-1);
  if (last === undefined) throw new Error('fixture path is empty');
  if (row.remove) Reflect.deleteProperty(parent, last);
  else Reflect.set(parent, last, row.value);
  return value;
}

async function score(evidence: unknown, metric: unknown = mcpUseV1) {
  const model = fakeModel([verdictText(true)]);
  const judge = looseMetricJudge(metric, { model });
  const result = await judge.score({
    evalCase: aCase('c', 'input'),
    output: evidence,
    ctx: fakeContext(),
  });
  return { result, model };
}

function nested(levels: number): object {
  let value = {};
  for (let index = 1; index < levels; index++) value = { k: value };
  return value;
}

describe('SDK-free MCP evidence', () => {
  it('projects tool, resource and prompt spans without private attributes or discovery', () => {
    const input = structuredClone(fixture);
    expect(mcpEvidenceOf(input.spans, input.servers, input.values)).toEqual(input.projected);
    expect(input).toEqual(fixture);
    const detached = mcpEvidence(input.servers, input.calls);
    Reflect.set(detached.servers[0]?.tools[0]?.inputSchema ?? {}, 'private', true);
    expect(input).toEqual(fixture);
    expect(mcpEvidence([], [])).toEqual({ servers: [], calls: [] });
    expect(mcpEvidenceOf([], [])).toEqual({ servers: [], calls: [] });
    expect(mcpEvidenceOf(fixture.spans.slice(-2), fixture.servers).calls).toEqual([]);
  });

  it.each(fixture.argumentOverrides)('projects $why', (row) => {
    const values = {
      ...fixture.values,
      [row.spanId]: { ...fixture.values[row.spanId], arguments: row.arguments },
    };
    const project = () => mcpEvidenceOf(fixture.spans, fixture.servers, values);
    if (row.error !== undefined) {
      expect(project).toThrow(row.error);
      return;
    }
    const calls = fixture.projected.calls.map((call) =>
      call.id === row.spanId ? { ...call, arguments: row.expectedArguments } : call,
    );
    expect(project()).toEqual({ servers: fixture.servers, calls });
  });

  it('reads GenAI tool attributes only with an MCP server identity, and lets supplied members replace capture', () => {
    const span: Span = {
      name: 'not a capability',
      spanId: 'x',
      status: 'ok',
      attributes: {
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': 'reserve',
        'gen_ai.tool.call.arguments': { id: 'P7', quantity: 1 },
        'gen_ai.tool.call.result': 'a string result is not parsed',
      },
    };
    expect(mcpEvidenceOf([span], fixture.servers).calls).toEqual([]);
    const evidence = mcpEvidenceOf([span], fixture.servers, {
      x: { server: 'catalog', result: null, error: true, turnId: 'a1' },
    });
    expect(evidence.calls).toEqual([
      {
        id: 'x',
        kind: 'tool',
        server: 'catalog',
        name: 'reserve',
        arguments: { id: 'P7', quantity: 1 },
        result: null,
        error: true,
        turnId: 'a1',
      },
    ]);
    const captured = { ...span, attributes: { ...span.attributes, 'server.address': 'catalog' } };
    expect(mcpEvidenceOf([captured], fixture.servers).calls[0]?.result).toBe(
      'a string result is not parsed',
    );
    for (const status of ['ok', 'error'] as const) {
      const errored = {
        ...captured,
        status,
        attributes: {
          ...captured.attributes,
          'gen_ai.tool.call.result': { isError: status === 'ok' },
        },
      };
      expect(mcpEvidenceOf([errored], fixture.servers).calls[0]?.error).toBe(true);
      expect(
        mcpEvidenceOf([errored], fixture.servers, { x: { error: false } }).calls[0]?.error,
      ).toBe(false);
    }
  });

  it.each(fixture.invalid)('rejects $why before a model call', async (row) => {
    const model = fakeModel([verdictText(true)]);
    const judge = looseMetricJudge(mcpUseV1, { model });
    await expect(
      judge.score({
        evalCase: aCase('c', 'input'),
        output: { request: 'Task', answer: 'Reply', mcp: edited(row) },
        ctx: fakeContext(),
      }),
    ).rejects.toThrow(`evidence.mcp must be valid MCP evidence: ${row.reason} for case c`);
    expect(model.requests).toHaveLength(0);
  });

  it('refuses missing results, malformed argument JSON and unused or unknown mappings', () => {
    for (const span of fixture.spans.slice(0, 3)) {
      const attributes = { ...span.attributes };
      Reflect.deleteProperty(attributes, 'gen_ai.tool.call.result');
      expect(() => mcpEvidenceOf([{ ...span, attributes }], fixture.servers)).toThrow(TypeError);
    }
    const span: Span = {
      name: 'x',
      spanId: 'x',
      status: 'ok',
      attributes: {
        'mcp.method.name': 'tools/call',
        'server.address': 'catalog',
        'gen_ai.tool.name': 'reserve',
        'gen_ai.tool.call.arguments': 'NaN',
        'gen_ai.tool.call.result': null,
      },
    };
    expect(() => mcpEvidenceOf([span], fixture.servers)).toThrow(
      'call arguments must be JSON text of an object',
    );
    expect(() => mcpEvidenceOf([], fixture.servers, { unknown: {} })).toThrow(
      'values keys must name selected span IDs',
    );
    expect(() => mcpEvidenceOf(fixture.spans.slice(-2), fixture.servers, { list: {} })).toThrow(
      'values keys must name selected span IDs',
    );
    const loose = mcpEvidenceOf as unknown as (
      spans: Span[],
      servers: McpServer[],
      values: unknown,
    ) => McpEvidence;
    for (const values of [null, [], { x: null }, { x: { extra: true } }]) {
      expect(() => loose([span], fixture.servers, values)).toThrow(TypeError);
    }
    const accessor = Object.defineProperty({}, 'result', {
      enumerable: true,
      get: () => {
        throw new Error('must not read accessors');
      },
    });
    expect(() => loose([span], fixture.servers, { x: accessor })).toThrow(
      'values must be plain JSON data',
    );
  });

  it('enforces the UTF-8 byte limit at its exact boundary', () => {
    const evidence = base();
    const call = { ...fixture.calls[0], result: '' } as McpCall;
    const bytes = new TextEncoder().encode(
      canonicalJson({ servers: evidence.servers, calls: [call] }),
    ).length;
    const result = 'é'.repeat(Math.floor((65_536 - bytes) / 2)) + 'x'.repeat((65_536 - bytes) % 2);
    expect(mcpEvidence(evidence.servers, [{ ...call, result }]).calls[0]?.result).toBe(result);
    expect(() => mcpEvidence(evidence.servers, [{ ...call, result: `${result}x` }])).toThrow(
      'at most 65536 UTF-8 bytes',
    );
  });

  it('enforces depth, finite JSON, no cycles, no accessors and no lone surrogates', () => {
    const call = fixture.calls[0] as McpCall;
    expect(mcpEvidence(fixture.servers, [{ ...call, result: nested(61) }]).calls).toHaveLength(1);
    expect(() => mcpEvidence(fixture.servers, [{ ...call, result: nested(62) }])).toThrow(
      'at most 64 container levels',
    );
    const cycle: Record<string, unknown> = {};
    cycle['self'] = cycle;
    const getter = Object.defineProperty({}, 'x', {
      enumerable: true,
      get: () => {
        throw new Error('must not run');
      },
    });
    const hole = [1, 2];
    Reflect.deleteProperty(hole, 0);
    for (const result of [NaN, Infinity, '\ud800', cycle, getter, new Date(), hole, undefined]) {
      expect(() => mcpEvidence(fixture.servers, [{ ...call, result }])).toThrow(TypeError);
    }
  });
});

describe('MCP metrics', () => {
  it.each(fixture.recipes)('$metric: $why', async (row) => {
    const model = fakeModel([verdictText(row.label, row.rationale)]);
    const judge = looseMetricJudge(metrics[row.metric], { model });
    const result = await judge.score({
      evalCase: aCase('c', 'input'),
      output: row.evidence,
      ctx: fakeContext(),
    });
    expect(result).toMatchObject({
      value: row.label ? 1 : 0,
      pass: row.label,
      reason: row.rationale,
    });
    expect(judge.version).toBe(`${row.metric}@1`);
    expect(model.requests).toHaveLength(1);
    expect(model.userPrompt()).not.toContain('NOT_SENT');
    const end = row.evidence.target
      ? fixture.conversation.turns.findIndex((turn) => turn.id === row.evidence.target)
      : fixture.conversation.turns.length;
    const calls = row.evidence.mcp.calls.filter(
      (call) =>
        !row.evidence.target ||
        fixture.conversation.turns.findIndex((turn) => turn.id === call.turnId) <= end,
    );
    expect(model.userPrompt()).toContain(
      `<mcp>\n${canonicalJson({ servers: fixture.servers, calls })}\n</mcp>`,
    );
    expect(model.requests[0]?.jsonSchema?.name).toBe(row.metric);
    if (row.evidence.target) {
      expect(model.userPrompt()).not.toContain('FUTURE_USER_ONLY');
      expect(model.userPrompt()).not.toContain('FUTURE_ANSWER_ONLY');
    }
  });

  it('sorts conversation calls by placement, excludes future calls and supports absent or null targets', async () => {
    const evidence = {
      conversation: fixture.conversation,
      target: 'a1',
      mcp: { servers: fixture.servers, calls: [...fixture.calls].reverse() },
    };
    const { model } = await score(evidence, mcpTurnUseV1);
    expect(model.userPrompt()).toContain(
      canonicalJson({ servers: fixture.servers, calls: fixture.calls.slice(0, 1) }),
    );
    expect(model.userPrompt()).not.toContain('"reservation":"R7"');
    for (const target of [null, undefined]) {
      const all = await score({ ...evidence, target }, mcpTurnUseV1);
      expect(all.model.userPrompt()).toContain(canonicalJson(base()));
    }
  });

  it('reads a stateful target once for both conversation and MCP selection', async () => {
    let targetReads = 0;
    const evidence = {
      conversation: fixture.conversation,
      get target() {
        targetReads++;
        return targetReads === 1 ? 'a1' : 'a2';
      },
      mcp: base(),
    };
    const { model } = await score(evidence, mcpTurnUseV1);
    const prompt = model.userPrompt();
    expect(prompt).toContain('I will check stock.');
    expect(prompt).not.toContain('I will reserve one P7.');
    expect(prompt).toContain(
      `<mcp>\n${canonicalJson({ servers: fixture.servers, calls: fixture.calls.slice(0, 1) })}\n</mcp>`,
    );
    expect(prompt).not.toContain('"reservation":"R7"');
    expect(targetReads).toBe(1);
  });

  it('validates future placement and the whole conversation before selecting a target', async () => {
    for (const turnId of ['missing', 'u1', undefined]) {
      const calls = fixture.calls.map((call) => ({ ...call }));
      Reflect.set(calls[2] ?? {}, 'turnId', turnId);
      if (turnId === undefined) Reflect.deleteProperty(calls[2] ?? {}, 'turnId');
      await expect(
        score(
          {
            conversation: fixture.conversation,
            target: 'a1',
            mcp: { servers: fixture.servers, calls },
          },
          mcpTurnUseV1,
        ),
      ).rejects.toThrow('each call turnId must name an assistant turn');
    }
    await expect(
      score({ conversation: fixture.conversation, target: 'u1', mcp: base() }, mcpTurnUseV1),
    ).rejects.toThrow('evidence.target');
    const conversation = structuredClone(fixture.conversation);
    Reflect.set(conversation.turns.at(-1) ?? {}, 'content', 3);
    await expect(score({ conversation, target: 'a1', mcp: base() }, mcpTurnUseV1)).rejects.toThrow(
      'evidence.conversation',
    );
  });

  it('keeps misuse and unreadable or failed model calls as errors, not quality failures', async () => {
    for (const kind of ['misuse', 'unreadable', 'network'] as const) {
      const model = fakeModel(() => {
        if (kind === 'network') throw new Error('offline');
        return kind === 'unreadable' ? '{"reason":"r","pass":"true"}' : verdictText(false);
      });
      const judge = looseMetricJudge(mcpUseV1, { model });
      const run = await runEval({
        name: 'mcp',
        dataset: { cases: [aCase('c', 'input')] },
        task: () => ({ request: 'Task', answer: 'Reply', mcp: kind === 'misuse' ? null : base() }),
        scorers: [judge],
      });
      expect(run.cases[0]?.outcome).toBe('error');
      expect(model.requests).toHaveLength(kind === 'misuse' ? 0 : 1);
    }
  });

  it('infers evidence in defineEval without generic arguments', () => {
    const model = fakeModel([verdictText(true)]);
    const definition = defineEval({
      name: 'mcp',
      dataset: { cases: [aCase('c', 'input')] },
      task: () => ({
        request: 'Task',
        answer: 'Reply',
        mcp: mcpEvidence(fixture.servers, fixture.calls),
      }),
      scorers: [metricJudge(mcpUseV1, { model })],
    });
    expectTypeOf(definition).toEqualTypeOf<
      EvalDefinition<string, { request: string; answer: string; mcp: McpEvidence }, unknown>
    >();
    expect(metricJudge(mcpTurnUseV1, { model }).name).toBe('mcp-turn-use');
    expect(metricJudge(mcpTaskCompletionV1, { model }).version).toBe('mcp-task-completion@1');
  });
});
