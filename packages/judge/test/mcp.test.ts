import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import {
  defineEval,
  type EvalDefinition,
  fromDecisionFunction,
  infrastructureError,
  runEval,
  type Span,
} from '@trialkit/core';
import { validateSpans } from '@trialkit/core/internal';
import { canonicalJson } from '@trialkit/core/util';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { readSpec, revive } from '../../core/test/helpers.js';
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
const validSpans = readSpec<Span[]>('fixtures/spans/valid.json');
const invalidSpans = readSpec<{ value: unknown; problem: string; projectionProblem?: string }[]>(
  'fixtures/spans/invalid.json',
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

function toolSpan(spanId: string, result: Span['attributes'][string]): Span {
  return {
    name: 'call',
    spanId,
    status: 'ok',
    attributes: {
      'mcp.method.name': 'tools/call',
      'server.address': 'catalog',
      'gen_ai.tool.name': 'find',
      'gen_ai.tool.call.arguments': {},
      'gen_ai.tool.call.result': result,
    },
  };
}

const RAW_SPAN_BYTES = 1_048_576;

function spanAtByteLimit() {
  const attributes = { fill: '' };
  const span: Span = { name: 'ignored', spanId: 'a', status: 'ok', attributes };
  attributes.fill = 'x'.repeat(RAW_SPAN_BYTES - JSON.stringify([span]).length);
  return { span, attributes };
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

  it('uses the same valid span fixture as core', () => {
    const values = { 'tool-1': { server: 'catalog' } };
    const checked = validateSpans(validSpans);
    const projected = mcpEvidenceOf(validSpans, [], values);
    expect(projected).toEqual(mcpEvidenceOf(checked, [], values));
    expect(projected.calls.map((call) => call.id)).toEqual(['tool-1']);
  });

  it.each(invalidSpans)('refuses the invalid span fixture: $problem', (row) => {
    const coreProblem = row.problem.replace('ctx.span: ', '');
    expect(() => validateSpans(revive(row.value), 'mcpEvidenceOf')).toThrow(
      new TypeError(`mcpEvidenceOf: ${coreProblem}`),
    );
    expect(() => mcpEvidenceOf(revive(row.value) as Span[], [])).toThrow(
      new TypeError(`mcpEvidenceOf: ${row.projectionProblem ?? coreProblem}`),
    );
  });

  it('rejects non-JSON property descriptors and prototypes at their paths', () => {
    let reads = 0;
    const getter = () => ++reads;
    const call = fixture.calls[0] as McpCall;
    const exoticPrototype = Object.create(Object.create(null));
    const cases = [
      [Object.defineProperty({}, 'secret', { get: getter }), '.secret'],
      [Object.defineProperty({}, 'hidden', { value: 1 }), '.hidden'],
      [{ toJSON: 'not a JSON property' }, '.toJSON'],
      [exoticPrototype, ''],
      [Object.setPrototypeOf([1], []), ''],
      [Object.assign([1], { extra: 2 }), '.extra'],
      [new Array(1), '[0]'],
    ] as const;
    for (const [result, suffix] of cases) {
      expect(() => mcpEvidence([], [{ ...call, result }])).toThrow(`mcp.calls[0].result${suffix}`);
    }
    expect(reads).toBe(0);
  });

  it('keeps the snapshot misuse message when prototype reflection throws', () => {
    const call = fixture.calls[0] as McpCall;
    const result = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw infrastructureError('upstream trap failure');
        },
      },
    );
    expect(() => mcpEvidence([], [{ ...call, result }])).toThrow(
      'mcp.calls[0].result must be plain JSON data',
    );
  });

  it('accepts plain objects and arrays parsed in another realm', () => {
    const input = runInNewContext('JSON.parse(source)', {
      source: JSON.stringify(fixture),
    }) as typeof fixture;
    expect(mcpEvidence(input.servers, input.calls)).toEqual(fixture.projected);
    expect(mcpEvidenceOf(input.spans, input.servers, input.values)).toEqual(fixture.projected);
  });

  it('projects dense span arrays and attribute arrays without an iterator', () => {
    const result = [1, 2];
    Object.setPrototypeOf(result, null);
    const spans = [toolSpan('a', result)];
    Object.setPrototypeOf(spans, null);
    expect(mcpEvidenceOf(spans, []).calls[0]?.result).toEqual([1, 2]);
  });

  it('rejects a span array iterator without invoking it', () => {
    let iterations = 0;
    const spans = [toolSpan('actual', null)];
    Object.defineProperty(spans, Symbol.iterator, {
      value() {
        iterations++;
        return [toolSpan('different', null)].values();
      },
    });
    expect(() => mcpEvidenceOf(spans, [])).toThrow(/spans.*Symbol\(Symbol\.iterator\)/);
    expect(iterations).toBe(0);
  });

  it('does not share an omitted span field with a JSON result', () => {
    const first = toolSpan('a', null);
    Object.defineProperty(first, 'end', { value: undefined, enumerable: true });
    expect(mcpEvidenceOf([first], []).calls[0]?.id).toBe('a');
    const second = toolSpan('b', null);
    Reflect.set(second.attributes, 'gen_ai.tool.call.result', first);
    expect(() => mcpEvidenceOf([first, second], [])).toThrow(/spans\[1\].*\.end/);
    expect(() => mcpEvidenceOf([second, first], [])).toThrow(/spans\[0\].*\.end/);
    expect(() => mcpEvidenceOf([first], [], { a: { result: first } })).toThrow(
      'values.a.result.end',
    );
    expect(Object.hasOwn(first, 'end')).toBe(true);
  });

  it.each(['record first', 'result first'] as const)(
    'does not count null optional fields on a span also used as an MCP result (%s)',
    (order) => {
      const first = toolSpan('a', null);
      Reflect.set(first, 'end', null);
      const second = toolSpan('b', null);
      Reflect.set(second.attributes, 'gen_ai.tool.call.result', first);
      const attributes = { fill: '' };
      const pad: Span = { name: 'ignored', spanId: 'pad', status: 'ok', attributes };
      const spans = order === 'record first' ? [first, second, pad] : [second, first, pad];
      attributes.fill = 'x'.repeat(RAW_SPAN_BYTES - JSON.stringify(validateSpans(spans)).length);
      expect(mcpEvidenceOf(spans, []).calls.find(({ id }) => id === 'b')?.result).toEqual(first);
      attributes.fill += 'x';
      expect(() => mcpEvidenceOf(spans, [])).toThrow('spans must not exceed 1048576 UTF-8 bytes');
    },
  );

  it('checks a span array element against its budget before enumerating extra keys', () => {
    let listed = 0;
    const array = new Proxy(Object.assign(['x'.repeat(RAW_SPAN_BYTES)], { extra: 1 }), {
      ownKeys(target) {
        listed++;
        return Reflect.ownKeys(target);
      },
    });
    expect(() => mcpEvidenceOf([toolSpan('a', array)], [])).toThrow(
      'spans must not exceed 1048576 UTF-8 bytes',
    );
    expect(listed).toBe(0);
  });

  it('stops at the core span count without reading the rejected record', () => {
    const spans = revive({ $spanList: { count: 1001 } }) as Span[];
    let reads = 0;
    const last = spans.at(-1);
    if (last === undefined) throw new Error('Fixture has no rejected span');
    Object.defineProperty(last, 'attributes', {
      get() {
        reads++;
        return {};
      },
    });
    expect(() => mcpEvidenceOf(spans, [])).toThrow('spans length must be at most 1000, got 1001');
    expect(reads).toBe(0);
  });

  it.each(['absent', 'undefined'] as const)(
    'omits %s optional fields at the span byte limit',
    (kind) => {
      const { span, attributes } = spanAtByteLimit();
      const input =
        kind === 'absent'
          ? span
          : { ...span, parentSpanId: undefined, start: undefined, end: undefined };
      expect(JSON.stringify([input])).toHaveLength(RAW_SPAN_BYTES);
      expect(mcpEvidenceOf([input], []).calls).toEqual([]);
      attributes.fill += 'x';
      expect(() => mcpEvidenceOf([input], [])).toThrow('spans must not exceed 1048576 UTF-8 bytes');
    },
  );

  it('checks the next enumerable field against the span byte budget before its getter', () => {
    const { span, attributes } = spanAtByteLimit();
    let reads = 0;
    Object.defineProperty(attributes, 'next', {
      enumerable: true,
      get() {
        reads++;
        throw new Error('unexpected read');
      },
    });
    expect(() => mcpEvidenceOf([span], [])).toThrow('spans must not exceed 1048576 UTF-8 bytes');
    expect(reads).toBe(0);
  });

  it('does not read a span array index if only its comma can fit', () => {
    const items = [''];
    const span: Span = { name: 'ignored', spanId: 'a', status: 'ok', attributes: { items } };
    items[0] = 'x'.repeat(RAW_SPAN_BYTES - JSON.stringify([span]).length - 1);
    let reads = 0;
    Object.defineProperty(items, '1', {
      enumerable: true,
      get() {
        reads++;
        throw new Error('unexpected index read');
      },
    });
    expect(() => mcpEvidenceOf([span], [])).toThrow('spans must not exceed 1048576 UTF-8 bytes');
    expect(reads).toBe(0);
  });

  it.each(['evidence', 'spans'] as const)('returns independent arguments from %s', (source) => {
    const shared = { limit: 5 };
    const spans = fixture.spans.slice(0, 2);
    const values = Object.fromEntries(
      spans.map(({ spanId }) => [spanId, { ...fixture.values[spanId], arguments: shared }]),
    );
    const calls = fixture.calls.slice(0, 2).map((call) => ({ ...call, arguments: shared }));
    const make = () =>
      source === 'evidence'
        ? mcpEvidence(fixture.servers, calls)
        : mcpEvidenceOf(spans, fixture.servers, values);
    const first = make();
    const second = make();
    expect(first.calls).toHaveLength(2);
    Reflect.set(first.calls[0]?.arguments ?? {}, 'limit', 1);
    expect(first.calls[0]?.arguments).toEqual({ limit: 1 });
    expect(first.calls[1]?.arguments).toEqual({ limit: 5 });
    expect(second.calls[0]?.arguments).toEqual({ limit: 5 });
    expect(shared.limit).toBe(5);
  });

  it('detaches a container shared by overrides, servers and spans', () => {
    const shared = { label: 'original' };
    const servers = base().servers;
    const tool = servers[0]?.tools[0];
    if (!tool) throw new Error('Fixture has no tool');
    Reflect.set(tool, 'inputSchema', shared);
    const projected = mcpEvidenceOf([toolSpan('s', shared)], servers, { s: { arguments: shared } });
    const call = projected.calls[0];
    const schema = projected.servers[0]?.tools[0]?.inputSchema;
    expect([schema, call?.arguments, call?.result]).toEqual(Array(3).fill(shared));
    Reflect.set(call?.arguments ?? {}, 'label', 'changed');
    expect([shared, schema, call?.result]).toEqual(Array(3).fill({ label: 'original' }));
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
    expect(() => loose([span], fixture.servers, { x: accessor })).toThrow('values.x.result');
  });

  it('enforces the UTF-8 byte limit at its exact boundary', () => {
    const evidence = base();
    const prefix = '😀\n\u0000"\\';
    const call = { ...fixture.calls[0], result: prefix } as McpCall;
    const bytes = new TextEncoder().encode(
      canonicalJson({ servers: evidence.servers, calls: [call] }),
    ).length;
    const left = 65_536 - bytes;
    const result = prefix + 'é'.repeat(Math.floor(left / 2)) + 'x'.repeat(left % 2);
    expect(mcpEvidence(evidence.servers, [{ ...call, result }]).calls[0]?.result).toBe(result);
    expect(() => mcpEvidence(evidence.servers, [{ ...call, result: `${result}x` }])).toThrow(
      'at most 65536 UTF-8 bytes',
    );
  });

  it.each(['single', 'shared'] as const)('stops reading once %s data exceeds the limit', (kind) => {
    const tail = { invalid: undefined };
    const first = { text: kind === 'single' ? 'x'.repeat(65_536) : '😀'.repeat(8_250) };
    const result = kind === 'single' ? { first, tail } : { first, second: first, tail };
    const call = { ...fixture.calls[0], result } as McpCall;
    expect(() => mcpEvidence([], [call])).toThrow('at most 65536 UTF-8 bytes');
  });

  it('bounds a dense oversized array before enumerating its keys', () => {
    let keyReads = 0;
    const backing = Array.from({ length: 32_768 }, () => 0);
    const result = new Proxy(backing, {
      ownKeys(value) {
        keyReads++;
        return Reflect.ownKeys(value);
      },
    });
    const call = { ...fixture.calls[0], result } as McpCall;
    expect(() => mcpEvidence([], [call])).toThrow('at most 65536 UTF-8 bytes');
    expect(keyReads).toBe(0);
  });

  it('accumulates projected bytes across calls and stops before pulling the next span', () => {
    const empty = mcpEvidenceOf([toolSpan('a', ''), toolSpan('b', '')], fixture.servers);
    const overhead = new TextEncoder().encode(canonicalJson(empty)).byteLength;
    const first = 'é'.repeat(10_000);
    const second = 'x'.repeat(65_536 - overhead - 20_000);
    const spans = [toolSpan('a', first), toolSpan('b', second)];
    expect(mcpEvidenceOf(spans, fixture.servers).calls[1]?.result).toBe(second);
    spans[1] = toolSpan('b', `${second}x`);
    let later = 0;
    Object.defineProperty(spans, '2', {
      enumerable: true,
      get() {
        later++;
        return toolSpan('not read', null);
      },
    });
    expect(() => mcpEvidenceOf(spans, fixture.servers)).toThrow('at most 65536 UTF-8 bytes');
    expect(later).toBe(0);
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
    expect(judge.version).toBe(`${row.metric}@1:reply2`);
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

  it.each([
    ['text', 'all'],
    ['text', 'target'],
    ['decisions', 'all'],
    ['decisions', 'target'],
  ] as const)('sends the measured MCP snapshot to %s (%s)', async (port, selection) => {
    const mcp = base();
    const expected = selection === 'all' ? mcp : { ...mcp, calls: mcp.calls.slice(0, 1) };
    const model = fakeModel([verdictText(true)]);
    let decisionMcp: unknown;
    const decisions = fromDecisionFunction('fake', ({ state, questions }) => {
      decisionMcp = (state as { mcp: unknown }).mcp;
      return {
        model: 'fake',
        answers: questions.map(({ name }) => ({ kind: 'yesNo', name, probability: 1 })),
      };
    });
    const metric = selection === 'all' ? mcpUseV1 : mcpTurnUseV1;
    const output =
      selection === 'all'
        ? { request: 'Check stock.', answer: 'In stock.', mcp }
        : { conversation: fixture.conversation, target: 'a1', mcp };
    const judge = looseMetricJudge(metric, port === 'text' ? { model } : { decisions });
    const result = await judge.score({ evalCase: aCase('c', 'input'), output, ctx: fakeContext() });
    expect(result.pass).toBe(true);
    const received =
      port === 'text'
        ? /<mcp>\n([\s\S]*?)\n<\/mcp>/.exec(model.userPrompt())?.[1]
        : canonicalJson(decisionMcp);
    const encoded = canonicalJson(expected);
    expect(received?.length).toBe(encoded.length);
    expect(received).toBe(encoded);
  });

  it('sends shared plain evidence in both the conversation and MCP', async () => {
    const shared = { label: 'shared' };
    const mcp = base();
    Reflect.set(mcp.calls[0] ?? {}, 'result', shared);
    const conversation = structuredClone(fixture.conversation);
    const assistant = conversation.turns.find((turn) => turn.id === 'a1');
    if (!assistant) throw new Error('Fixture has no a1 turn');
    assistant.toolCalls = [{ id: 'test', name: 'find', arguments: shared }];
    const model = fakeModel([verdictText(true)]);
    const result = await metricJudge(mcpTurnUseV1, { model }).score({
      evalCase: aCase('c', 'input'),
      output: { conversation, target: 'a1', mcp },
      ctx: fakeContext(),
    });
    expect(result).toMatchObject({ pass: true });
    expect(model.userPrompt().match(/"label":"shared"/g)).toHaveLength(2);
  });

  it('preserves the exact number in both the MCP helper and custom decision port', async () => {
    const input = base();
    Reflect.set(input.calls[0] ?? {}, 'result', -0);
    const mcp = mcpEvidence(input.servers, input.calls);
    let seen: unknown;
    const decisions = fromDecisionFunction('fake', ({ state, questions }) => {
      const selected = Reflect.get(state as object, 'mcp') as McpEvidence;
      seen = selected.calls[0]?.result;
      return {
        model: 'fake',
        answers: questions.map(({ name }) => ({ kind: 'yesNo', name, probability: 1 })),
      };
    });
    const judge = metricJudge(mcpUseV1, { decisions });
    const result = await judge.score({
      evalCase: aCase('c', 'input'),
      output: { request: 'Task', answer: 'Reply', mcp },
      ctx: fakeContext(),
    });
    expect(result).toMatchObject({ pass: true });
    expect([mcp.calls[0]?.result, seen]).toEqual([-0, -0]);
  });

  it.each(['field', 'picker', 'infrastructure', 'misuse'] as const)(
    'classifies MCP evidence errors: %s',
    async (source) => {
      let reads = 0;
      const model = fakeModel([]);
      const judge = metricJudge(mcpUseV1, {
        model,
        evidence: () => {
          if (source === 'picker') throw new Error('picker unavailable');
          if (source === 'infrastructure') throw infrastructureError('picker unavailable');
          if (source === 'misuse') mcpEvidence([], [{} as McpCall]);
          return {
            request: 'Task',
            answer: 'Reply',
            get mcp(): never {
              reads++;
              throw new Error('MCP field unavailable');
            },
          };
        },
      });
      const run = await runEval({
        name: 'MCP evidence boundary',
        dataset: { cases: [aCase('c', 'input')] },
        task: () => 'unused',
        scorers: [judge],
      });
      const trial = run.cases[0]?.trials[0];
      if (source === 'picker') {
        expect(trial).toMatchObject({
          outcome: 'fail',
          scores: [{ reason: 'picker unavailable' }],
        });
      } else if (source !== 'field') {
        expect(trial).toMatchObject({ outcome: 'error', errorClass: source, scores: [] });
      } else {
        expect(trial).toMatchObject({ outcome: 'error', errorClass: 'misuse', scores: [] });
        expect(trial?.error?.message).toContain('evidence.mcp must be plain JSON data');
        expect(trial?.error?.cause).toBeUndefined();
      }
      expect(reads).toBe(0);
      expect(model.requests).toEqual([]);
    },
  );

  it.each(['text', 'decisions'] as const)('counts bytes in excluded calls (%s)', async (port) => {
    const mcp = base();
    const calls = mcp.calls.map((call) =>
      call.id === 'receipt' ? { ...call, result: 'é'.repeat(32_768) } : call,
    );
    const model = fakeModel([]);
    let decisionCalls = 0;
    const decisions = fromDecisionFunction('fake', () => {
      decisionCalls++;
      return { model: 'fake', answers: [] };
    });
    const judge = metricJudge(mcpTurnUseV1, port === 'text' ? { model } : { decisions });
    await expect(
      judge.score({
        evalCase: aCase('c', 'input'),
        output: { conversation: fixture.conversation, target: 'a1', mcp: { ...mcp, calls } },
        ctx: fakeContext(),
      }),
    ).rejects.toThrow('at most 65536 UTF-8 bytes');
    expect(model.requests).toEqual([]);
    expect(decisionCalls).toBe(0);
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
    expect(metricJudge(mcpTaskCompletionV1, { model }).version).toBe(
      'mcp-task-completion@1:reply2',
    );
  });
});
