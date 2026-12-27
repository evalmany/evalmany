import { defineEval, infrastructureError, runEval, type Scorer } from '@evalmany/core';
import { expect, it } from 'vitest';
import {
  type ConversationToolCallSpec,
  type ConversationToolCallsOptions,
  conversationToolCalls,
  type ToolCallOrder,
} from '../src/index.js';
import { readFixture, scoreOf } from './helpers.js';

type Options = ConversationToolCallsOptions<unknown, unknown>;

interface Expectations {
  why: string;
  expected: ConversationToolCallSpec[];
  options?: Options;
}

interface Evidence extends Expectations {
  conversation: string;
}

const fixture = readFixture<{
  version: string;
  pickerSkipReason: string;
  conversations: Record<string, unknown>;
  scores: (Evidence & { value: number; pass: boolean; reasonIncludes?: string[]; span?: string })[];
  invalidExpected: (Expectations & { error: string })[];
  invalidEvidence: (Evidence & { error?: string; picker?: 'optional' | 'required' })[];
  limits: { order: ToolCallOrder; maximum: number }[];
}>('conversation-tool-calls.json');

async function grade(
  output: unknown,
  expected: unknown,
  scorer: Scorer<unknown, unknown, unknown>,
  span?: string,
) {
  const run = await runEval(
    defineEval({
      name: 'book a flight',
      dataset: { cases: [{ id: 'flight', input: 'Tokyo', expected }] },
      task: (_input, ctx) => {
        if (span !== undefined) {
          ctx.span({
            name: span,
            spanId: 'book',
            status: 'ok',
            attributes: { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': span },
          });
        }
        return output;
      },
      scorers: [scorer],
    }),
  );
  return run.cases[0]?.trials[0];
}

it.each(fixture.scores)('$why', async (row) => {
  const scorer = conversationToolCalls(row.options);
  expect(scorer.version).toBe(fixture.version);
  const trial = await grade(
    fixture.conversations[row.conversation],
    row.expected,
    scorer,
    row.span,
  );
  expect(trial?.outcome).toBe(row.pass ? 'pass' : 'fail');
  expect(trial?.scores[0]).toMatchObject({
    name: 'conversation-tool-calls',
    value: row.value,
    pass: row.pass,
  });
  for (const detail of row.reasonIncludes ?? []) expect(trial?.scores[0]?.reason).toContain(detail);
});

it.each(fixture.invalidExpected)('refuses invalid expectations: $why', async (row) => {
  expect(() => conversationToolCalls({ ...row.options, expected: row.expected })).toThrow(
    row.error,
  );
  for (const expected of [
    undefined,
    (reference: unknown) => reference as ConversationToolCallSpec[],
  ]) {
    const trial = await grade(
      fixture.conversations['booking'],
      row.expected,
      conversationToolCalls({
        ...row.options,
        expected,
        output: () => {
          throw infrastructureError('the reference must be checked first');
        },
      }),
    );
    expect(trial).toMatchObject({ outcome: 'error', errorClass: 'misuse', scores: [] });
    expect(trial?.error?.message).toContain(row.error);
  }
});

it.each(fixture.invalidEvidence)('refuses invalid evidence: $why', async (row) => {
  const { picker } = row;
  const output: Options['output'] =
    picker === undefined
      ? undefined
      : (value) => {
          const wrapped = value as { agent: { transcript: undefined } };
          return picker === 'optional' ? wrapped.agent?.transcript : wrapped.agent.transcript;
        };
  const trial = await grade(
    fixture.conversations[row.conversation],
    row.expected,
    conversationToolCalls({ ...row.options, output }),
  );
  expect(trial).toMatchObject({ outcome: 'error', errorClass: 'misuse', scores: [] });
  expect(trial?.error?.message).toContain('case flight');
  if (row.error !== undefined) expect(trial?.error?.message).toContain(row.error);
});

it.each(fixture.limits)('limits $order calls across the transcript', async ({ order, maximum }) => {
  const book = { name: 'book_flight', turn: 1 };
  const scorer = conversationToolCalls({ order, expected: [book] });
  const transcript = (count: number) => ({
    turns: [
      { role: 'user' },
      { role: 'assistant', toolCalls: [{ name: book.name }] },
      { role: 'assistant', toolCalls: Array.from({ length: count - 1 }, () => ({ name: 'log' })) },
    ],
  });
  expect(await scoreOf(scorer, transcript(maximum))).toMatchObject({ value: 1, pass: true });
  const over = await grade(transcript(maximum + 1), undefined, scorer);
  expect(over).toMatchObject({ outcome: 'error', errorClass: 'misuse' });
  expect(over?.error?.message).toContain(`at most ${maximum} calls`);
  expect(() =>
    conversationToolCalls({ order, expected: Array.from({ length: maximum + 1 }, () => book) }),
  ).toThrow(`at most ${maximum} calls`);
});

it('selects a wrapped conversation and case reference inside defineEval', async () => {
  const dialogue = (destination: string) => ({
    turns: [
      { id: 'u1', role: 'user', content: `Book a flight to ${destination}.` },
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'b', name: 'book_flight', arguments: { destination } }],
      },
    ] as const,
  });
  const result = await runEval(
    defineEval({
      name: 'book a flight',
      dataset: {
        cases: [
          {
            id: 'flight',
            input: 'tokyo',
            expected: { calls: [{ name: 'book_flight', args: { destination: 'TOKYO' }, turn: 1 }] },
          },
        ],
      },
      task: (city) => ({ transcript: dialogue(city.toUpperCase()) }),
      scorers: [
        conversationToolCalls({
          name: 'destination',
          argsMatch: 'equal',
          output: (answer: { transcript: ReturnType<typeof dialogue> }) => answer.transcript,
          expected: (reference: { calls: ConversationToolCallSpec[] }) => reference.calls,
        }),
      ],
    }),
  );
  expect(result.cases[0]?.trials[0]?.scores[0]).toMatchObject({ name: 'destination', pass: true });
});

it('keeps the fixed pin and argument snapshot after the caller edits it', async () => {
  const call = { name: 'book_flight', turn: 4, args: { flight: 'F1' } };
  const scorer = conversationToolCalls({ expected: [call], argsMatch: 'equal' });
  call.turn = 1;
  call.args.flight = 'F2';
  expect(await scoreOf(scorer, fixture.conversations['booking'])).toMatchObject({
    value: 1,
    pass: true,
  });
});

it('keeps infrastructure failures from the evidence picker', async () => {
  const scorer = conversationToolCalls({
    expected: [{ name: 'book_flight' }],
    output: () => {
      throw infrastructureError('trace store not reachable');
    },
  });
  const trial = await grade(undefined, undefined, scorer);
  expect(trial).toMatchObject({ outcome: 'error', errorClass: 'infrastructure', scores: [] });
  expect(trial?.error?.message).toContain('trace store not reachable');
});

it('keeps an explicit skip from the evidence picker', async () => {
  const run = await runEval(
    defineEval({
      name: 'book a flight',
      dataset: { cases: [{ id: 'flight', input: 'Tokyo' }] },
      task: (_input, ctx) => ({ unsupported: () => ctx.skip(fixture.pickerSkipReason) }),
      scorers: [
        conversationToolCalls({
          expected: [{ name: 'book_flight' }],
          output: (value: { unsupported: () => never }) => value.unsupported(),
        }),
      ],
    }),
  );
  expect(run.cases[0]).toMatchObject({
    outcome: 'skip',
    reason: fixture.pickerSkipReason,
    trials: [],
  });
});

it.each([-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY, '0.5', true])(
  'refuses invalid threshold %s at creation',
  (threshold) => {
    expect(() => conversationToolCalls({ threshold: threshold as number })).toThrow(
      'threshold must be from 0 to 1',
    );
  },
);

it.each([
  ['order', 'loose'],
  ['argsMatch', 'loose'],
  ['resultsMatch', 'loose'],
  ['output', 'conversation'],
])('refuses an invalid %s option at creation', (option, value) => {
  expect(() => conversationToolCalls({ [option]: value } as Options)).toThrow(`${option} must be`);
});

it('refuses misspelled options at creation', () => {
  expect(() => conversationToolCalls({ threshhold: 1 } as never)).toThrow(
    '"threshhold" is not an option',
  );
});
