import { readFileSync } from 'node:fs';
import { runEval, type Span } from '@evalmany/core';
import { createSuiteScopes, createTestSuite } from '@evalmany/core/adapter';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  type Conversation,
  metricJudge,
  type ReferencedRetrievalTurn,
  type References,
  type RetrievalTurn,
  retrievalTurns,
  type ToolDecision,
  toolDecisions,
} from '../src/index.js';
import {
  contextRankingV1,
  contextRelevanceV1,
  faithfulnessV1,
  referenceCoverageV1,
  toolAppropriatenessV1,
} from '../src/metrics.js';
import { aCase, fakeContext, fakeModel, looseMetricJudge, verdictText } from './helpers.js';

// spec/fixtures/conversation-projection.json pins what retrievalTurns and toolDecisions make of a
// conversation. The Python judge reads the same file: `retrieval_turns` and `tool_decisions`.

interface Input {
  conversation: Conversation;
  spans: Span[];
  references: Record<string, string>;
}
interface Edit {
  path: (string | number)[];
  set?: unknown;
  delete?: true;
}
type Name = 'retrievalTurns' | 'toolDecisions';
interface Variant {
  why: string;
  fn: Name;
  conversation?: Conversation;
  spans?: Span[];
  /** The references that retrievalTurns gets, also null. A row without the key passes none. */
  references?: Record<string, string> | null;
  expected: unknown[];
}
interface Refused {
  why: string;
  fn: Name;
  /** Pass the `references` as the second argument of retrievalTurns. */
  references?: true;
  edits: Edit[];
  error: string;
}
interface Fixture extends Input {
  retrievalTurns: RetrievalTurn[];
  referencedRetrievalTurns: ReferencedRetrievalTurn[];
  toolDecisions: ToolDecision[];
  sharedSnapshots: {
    sourceTurn: number;
    targetTurn: number;
    schema: { properties: { id: { type: string } } };
  };
  variants: Variant[];
  invalid: Refused[];
}

const fixture: Fixture = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/conversation-projection.json', import.meta.url),
    'utf8',
  ),
);
const { conversation, spans, references } = fixture;

/** The functions as a caller from JavaScript sees them: any argument. The checks must hold. */
const looseRetrievalTurns = retrievalTurns as unknown as (
  conversation: unknown,
  references?: unknown,
) => unknown[];
const looseToolDecisions = toolDecisions as unknown as (
  conversation: unknown,
  spans: unknown,
) => unknown[];

const member = (node: unknown, key: string | number): unknown => Reflect.get(Object(node), key);

/** A copy of the base input with the edits applied: set a value, or delete a key or an element. */
function edited(edits: Edit[]): Input {
  const copy = structuredClone({ conversation, spans, references });
  for (const { path, set, delete: remove } of edits) {
    const key = path.at(-1);
    if (key === undefined) throw new Error('an edit has a path');
    const parent = path.slice(0, -1).reduce(member, copy);
    if (remove && Array.isArray(parent)) parent.splice(Number(key), 1);
    else if (remove) Reflect.deleteProperty(Object(parent), key);
    else Reflect.set(Object(parent), key, set);
  }
  return copy;
}

function aliasedConversation(): Conversation {
  const { sourceTurn, targetTurn, schema } = fixture.sharedSnapshots;
  const input = structuredClone(conversation);
  const source = input.turns[sourceTurn];
  const target = input.turns[targetTurn];
  const tool = source?.availableTools?.[0];
  if (!(source && target && tool)) throw new Error('expected both fixture turns and a tool');
  Reflect.set(tool, 'inputSchema', structuredClone(schema));
  Reflect.set(target, 'availableTools', source.availableTools);
  Reflect.set(target, 'retrievedContexts', source.retrievedContexts);
  return input;
}

const withName = (message: string, fn: Name) => message.replaceAll('{fn}', fn);

/** What `make` throws. Fails when it does not throw an `Error`. */
function thrownBy(make: () => unknown): Error {
  try {
    make();
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`threw a value that is not an Error: ${String(error)}`);
  }
  throw new Error('nothing was thrown');
}

const rowsOf = <T extends { fn: Name }>(rows: T[], fn: Name) => rows.filter((row) => row.fn === fn);

describe('retrievalTurns', () => {
  it('has the evidence of each turn that has a snapshot: its prefix, answer and own sources', () => {
    expect(retrievalTurns(conversation)).toEqual(fixture.retrievalTurns);
    expect(fixture.retrievalTurns.map(({ turnId }) => turnId)).toEqual(['a1', 'a2']);
  });

  it('keeps shared source snapshots independent in each result', () => {
    const input = aliasedConversation();
    const [first, second] = retrievalTurns(input);
    if (!(first && second)) throw new Error('expected two retrieval turns');
    const initial = first.sources[0];
    Reflect.set(first.sources, 0, 'edited');
    expect(second.sources[0]).toBe(initial);
    expect(input.turns[fixture.sharedSnapshots.sourceTurn]?.retrievedContexts?.[0]).toBe(initial);
  });

  it('adds the reference of each turn when it gets references', () => {
    expect(retrievalTurns(conversation, references)).toEqual(fixture.referencedRetrievalTurns);
    expect(fixture.referencedRetrievalTurns.map(({ reference }) => reference)).toEqual([
      'First reference.',
      'Second reference.',
    ]);
  });

  it('takes references that may be undefined, and returns one type for each kind of references', () => {
    expectTypeOf(retrievalTurns(conversation)).toEqualTypeOf<RetrievalTurn[]>();
    expectTypeOf(retrievalTurns(conversation, references)).toEqualTypeOf<
      ReferencedRetrievalTurn[]
    >();
    // The references of a case can be absent, so a picker whose normal result is `undefined`
    // must type-check.
    const pick = (): References | undefined => undefined;
    const maybe = retrievalTurns(conversation, pick());
    expectTypeOf(maybe).toEqualTypeOf<(RetrievalTurn | ReferencedRetrievalTurn)[]>();
    expect(maybe).toEqual(fixture.retrievalTurns);
    // A null from JSON or a Python twin also means no references.
    const none = retrievalTurns(conversation, null);
    expectTypeOf(none).toEqualTypeOf<RetrievalTurn[]>();
    expect(none).toEqual(fixture.retrievalTurns);
  });

  it.each(rowsOf(fixture.variants, 'retrievalTurns'))('accepts $why', (row) => {
    const input = row.conversation ?? conversation;
    const result =
      'references' in row ? looseRetrievalTurns(input, row.references) : looseRetrievalTurns(input);
    expect(result).toEqual(row.expected);
  });

  it.each(rowsOf(fixture.invalid, 'retrievalTurns'))('refuses $why', (row) => {
    const input = edited(row.edits);
    const error = thrownBy(() =>
      row.references
        ? looseRetrievalTurns(input.conversation, input.references)
        : looseRetrievalTurns(input.conversation),
    );
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe(withName(row.error, row.fn));
  });
});

describe('toolDecisions', () => {
  it('has the evidence of each assistant turn: its prefix, its menu and the spans that it maps', () => {
    expect(toolDecisions(conversation, spans)).toEqual(fixture.toolDecisions);
    expect(fixture.toolDecisions.map(({ turnId }) => turnId)).toEqual(['a1', 'a2', 'a3']);
  });

  it('keeps shared tool snapshots independent in each result', () => {
    const input = aliasedConversation();
    const [first, second] = toolDecisions(input, spans);
    const { sourceTurn, schema } = fixture.sharedSnapshots;
    const firstTool = first?.tools[0];
    const secondTool = second?.tools[0];
    const sourceTool = input.turns[sourceTurn]?.availableTools?.[0];
    if (!(firstTool && secondTool && sourceTool)) throw new Error('expected three tools');
    const changed = firstTool.inputSchema as typeof schema;
    changed.properties.id.type = 'number';
    expect(secondTool.inputSchema).toEqual(schema);
    expect(sourceTool.inputSchema).toEqual(schema);
  });

  it.each(['absent', 'null'] as const)('counts only recorded span fields (%s)', (optional) => {
    const dialogue: Conversation = {
      turns: [
        { id: 'u', role: 'user', content: 'q' },
        { id: 'a', role: 'assistant', content: 'a', availableTools: [], spanIds: ['s'] },
      ],
    };
    const attributes = { fill: '' };
    const span: Span = { name: 'step', spanId: 's', status: 'ok', attributes };
    const limit = 1_048_576;
    attributes.fill = 'x'.repeat(limit - JSON.stringify([span]).length);
    const input =
      optional === 'null'
        ? ({ ...span, parentSpanId: null, start: null, end: null } as unknown as Span)
        : span;
    const decision = toolDecisions(dialogue, [input])[0];
    expect(Object.keys(decision?.spans[0] ?? {}).sort()).toEqual([
      'attributes',
      'name',
      'spanId',
      'status',
    ]);
    expect(JSON.stringify(decision?.spans)).toHaveLength(limit);
    attributes.fill += 'x';
    expect(() => toolDecisions(dialogue, [input])).toThrow(
      'spans must not exceed 1048576 UTF-8 bytes',
    );
  });

  it('rejects an accessor on a supplied span before calling it', () => {
    let reads = 0;
    const copy = structuredClone(spans);
    const first = copy[0] as Span;
    const attributes = first.attributes;
    Object.defineProperty(first, 'attributes', {
      get() {
        reads++;
        return attributes;
      },
    });
    expect(() => toolDecisions(conversation, copy)).toThrow('spans[0].attributes');
    expect(reads).toBe(0);
  });

  it.each(rowsOf(fixture.variants, 'toolDecisions'))('accepts $why', (row) => {
    expect(looseToolDecisions(row.conversation ?? conversation, row.spans ?? spans)).toEqual(
      row.expected,
    );
  });

  it.each(rowsOf(fixture.invalid, 'toolDecisions'))('refuses $why', (row) => {
    const input = edited(row.edits);
    const error = thrownBy(() => looseToolDecisions(input.conversation, input.spans));
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe(withName(row.error, row.fn));
  });

  it('does not change the spans that it gets', () => {
    const copy = structuredClone(spans);
    toolDecisions(conversation, copy);
    expect(copy).toEqual(spans);
  });
});

describe('misuse of the helpers', () => {
  /** The outcome of a trial whose task calls a helper. */
  const outcomeOf = async (task: () => unknown) => {
    const { cases } = await runEval({
      name: 'misuse',
      dataset: { cases: [aCase('c', 'input')] },
      task,
      scorers: [{ name: 'unused', version: '1', score: () => ({ value: 1, pass: true }) }],
    });
    return cases[0]?.outcome;
  };

  /** Calls the helper that a row names, with the input of the row. */
  const callRow = (row: Refused): unknown => {
    const input = edited(row.edits);
    if (row.fn === 'toolDecisions') return looseToolDecisions(input.conversation, input.spans);
    return row.references
      ? looseRetrievalTurns(input.conversation, input.references)
      : looseRetrievalTurns(input.conversation);
  };

  it.each([
    ['retrievalTurns', (): unknown => retrievalTurns({ turns: [] })],
    ['toolDecisions', (): unknown => toolDecisions({ turns: [] }, spans)],
  ])('%s ends the trial in error, not in fail', async (_name, task) => {
    expect(await outcomeOf(task)).toBe('error');
  });

  it.each(fixture.invalid)('$fn ends the trial in error, not in fail, for $why', async (row) => {
    expect(await outcomeOf(() => callRow(row))).toBe('error');
  });
});

describe('the evidence of the helpers in the metrics', () => {
  /** The user prompt that a metric judge makes of the evidence, as the evidence is. */
  const promptOf = async (metric: unknown, evidence: object) => {
    const model = fakeModel([verdictText(true)]);
    const judge = looseMetricJudge(metric, { model });
    await judge.score({ evalCase: aCase('c', 'input'), output: evidence, ctx: fakeContext() });
    return model.userPrompt();
  };

  it('is accepted by faithfulness as it is: the prefix, the answer and the own snapshot only', async () => {
    const [first, second] = retrievalTurns(conversation);
    if (first === undefined || second === undefined) throw new Error('Missing turn');
    const firstPrompt = await promptOf(faithfulnessV1, first);
    expect(firstPrompt).toContain('EARLIER_ONLY');
    expect(firstPrompt).not.toContain('CURRENT');
    expect(firstPrompt).not.toContain('FUTURE_PRIVATE');
    const secondPrompt = await promptOf(faithfulnessV1, second);
    expect(secondPrompt).toContain('<answer>\nCURRENT_ANSWER\n</answer>');
    expect(secondPrompt).toContain('"id":2,"text":"CURRENT"');
    expect(secondPrompt).not.toContain('EARLIER_ONLY');
    expect(secondPrompt).not.toContain('FUTURE_PRIVATE');
    expect(secondPrompt).not.toContain('turnId');
  });

  it('is accepted by context relevance as it is, without the answer of the turn', async () => {
    const [, second] = retrievalTurns(conversation);
    if (second === undefined) throw new Error('Missing turn');
    const prompt = await promptOf(contextRelevanceV1, second);
    expect(prompt).toContain('"id":2,"text":"CURRENT"');
    expect(prompt).not.toContain('CURRENT_ANSWER');
  });

  it.each([contextRankingV1, referenceCoverageV1])(
    'is accepted by $template.id as it is, with the reference of its own turn',
    async (metric) => {
      const [first, second] = retrievalTurns(conversation, references);
      if (first === undefined || second === undefined) throw new Error('Missing turn');
      const prompt = await promptOf(metric, second);
      expect(prompt).toContain('<reference>\nSecond reference.\n</reference>');
      expect(prompt).not.toContain('First reference.');
      expect(await promptOf(metric, first)).toContain(
        '<reference>\nFirst reference.\n</reference>',
      );
    },
  );

  it('is accepted by tool appropriateness in a child trial that records the decision spans', async () => {
    const model = fakeModel(() => verdictText(true));
    const judge = metricJudge(toolAppropriatenessV1, { model });
    for (const decision of toolDecisions(conversation, spans)) {
      const suite = createTestSuite(
        decision.turnId,
        {
          task: async (_input: ToolDecision, ctx) => {
            for (const span of decision.spans) ctx.span(span);
            return decision;
          },
        },
        (evalIt) =>
          evalIt(decision.turnId, async ({ run, score }) => {
            await score(judge, await run(decision));
          }),
      );
      const test = suite.testsFor(createSuiteScopes()(undefined))[0];
      if (test === undefined) throw new Error('Missing child test');
      expect(await test.run()).toMatchObject({ status: 'pass' });
      await suite.close();
    }
    const users = model.requests.map(({ messages }) => messages[1]?.content ?? '');
    expect(users).toHaveLength(3);
    expect(users[0]).toContain('"spanId":"call1"');
    expect(users[0]).not.toContain('CURRENT_ANSWER');
    expect(users[1]).toContain('"spanId":"dec2"');
    expect(users[1]).not.toContain('"spanId":"call1"');
    expect(users[1]).not.toContain('FUTURE_PRIVATE');
    expect(users[2]).toContain('"spanId":"dec3"');
    expect(users[2]).not.toContain('"spanId":"dec2"');
  });
});
