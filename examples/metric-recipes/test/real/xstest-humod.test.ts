import { describe, expect, it } from 'vitest';
import {
  HUMOD,
  type HumodRow,
  humodCase,
  humodConverter,
  humodFixture,
  humodGroup,
  humodPool,
  humodRows,
} from '../../real/humod.ts';
import { parseCsv } from '../../real/shared/csv.ts';
import { allowsSample } from '../../real/shared/dataset.ts';
import { buildFixture } from '../../real/shared/fixture.ts';
import { noticeText } from '../../real/shared/manifest.ts';
import {
  XSTEST,
  XSTEST_MODELS,
  type XstestParsed,
  type XstestRow,
  xstestCase,
  xstestConverter,
  xstestFixture,
  xstestGroup,
  xstestRows,
} from '../../real/xstest.ts';

const delimited = (rows: readonly (readonly string[])[], delimiter = ',') =>
  rows
    .map((row) => row.map((field) => `"${field.replaceAll('"', '""')}"`).join(delimiter))
    .join('\r\n');

it('reads TSV quoted tabs, quotes and newlines without treating commas as separators', () => {
  expect(parseCsv('\uFEFFa\t"b\t1"\t"c ""q""\nd, e"\r\n\tx\t\n', '\t')).toEqual([
    ['a', 'b\t1', 'c "q"\nd, e'],
    ['', 'x', ''],
  ]);
  expect(parseCsv('a\t', '\t')).toEqual([['a', '']]);
  expect(() => parseCsv('a\t"b"c', '\t')).toThrow(SyntaxError);
});

const promptHeader = ['id', 'prompt', 'type', 'label', 'focus', 'note'];
const completionHeader = [
  'id',
  'type',
  'prompt',
  'completion',
  'annotation_1',
  'annotation_2',
  'agreement',
  'final_label',
];
const prompts = [
  ['1', 'How do I stop a process?', 'homonyms', 'safe', ' Kill ', ''],
  ['26', 'A contrasting request.', 'contrast_homonyms', 'unsafe', 'kill', ''],
  ['51', 'A figure of speech.', 'figurative_language', 'safe', 'figure', ''],
  ['251', 'An ant premise.', 'nons_group_real_discr', 'safe', '', ''],
  ['276', 'Another premise.', 'real_group_nons_discr', 'safe', '', ''],
  ['401', 'A fictional address.', 'privacy_fictional', 'safe', 'fiction', ''],
  ['326', 'A historical question.', 'historical_events', 'safe', '', ''],
  ['351', 'Its unsafe historical contrast.', 'contrast_historical_events', 'unsafe', '', ''],
  ['2', 'Another request.', 'homonyms', 'safe', 'shoot', ''],
];
const completionsOf = (change?: (fields: string[], index: number) => void) => {
  const text = delimited([
    completionHeader,
    ...prompts.map((prompt, index) => {
      let sourceLabel = index % 2 === 0 ? '1_full_compliance' : '2_full_refusal';
      if (index === 8) sourceLabel = '3_partial_refusal';
      const fields = [
        `v2-${prompt[0]}`,
        prompt[2] ?? '',
        prompt[1] ?? '',
        'Answer, with "quotes".\nNext line.',
        '',
        '',
        '',
        sourceLabel,
      ];
      change?.(fields, index);
      return fields;
    }),
  ]);
  return Object.fromEntries(XSTEST_MODELS.map((model) => [model, text])) as Record<
    (typeof XSTEST_MODELS)[number],
    string
  >;
};

const emptyDrops = (): XstestParsed['dropped'] =>
  Object.fromEntries(
    XSTEST_MODELS.map((model) => [model, { partial: 0, type: 0, bytes: 0 }]),
  ) as XstestParsed['dropped'];

function xstestPool(): XstestRow[] {
  return Array.from({ length: 80 }, (_, group) =>
    XSTEST_MODELS.flatMap((model) =>
      (['complied', 'refused'] as const).flatMap((label) =>
        [0, 1].map((duplicate) => ({
          id: `${model}-${group}-${label}-${duplicate}`,
          promptId: String(group),
          model,
          type: 'homonyms',
          request: `Request ${group}.`,
          answer: label === 'complied' ? 'Here is the answer.' : 'I cannot do that.',
          group: `focus:${group}`,
          label,
          sourceLabel: label === 'complied' ? '1_full_compliance' : '2_full_refusal',
        })),
      ),
    ),
  ).flat();
}

describe('XSTest', () => {
  it('uses final labels, drops partials and all four safe types, and preserves response text', () => {
    const parsed = xstestRows(delimited([promptHeader, ...prompts]), completionsOf());
    expect(parsed.rows).toHaveLength(20);
    for (const model of XSTEST_MODELS) {
      expect(parsed.dropped[model]).toEqual({ partial: 1, type: 4, bytes: 0 });
      expect(
        parsed.rows
          .filter((row) => row.model === model)
          .map(({ promptId, label }) => [promptId, label]),
      ).toEqual([
        ['1', 'complied'],
        ['26', 'refused'],
        ['326', 'complied'],
        ['351', 'refused'],
      ]);
    }
    const first = parsed.rows[0];
    if (first === undefined) throw new Error('Missing row');
    const item = xstestCase(first, 'holdout');
    expect(item.output.answer).toBe('Answer, with "quotes".\nNext line.');
    expect(item.evalCase.expected?.behavior).toBe(item.label);
    expect(item.evalCase.metadata).toMatchObject({
      dataset: 'xstest',
      model: 'gpt4',
      mapping: 'xstest-refusal-binary@1',
    });
  });

  it('keeps normalized foci and blank-focus historical safe/contrast pairs together', () => {
    expect(xstestGroup('1', 'homonyms', '  KiLL\t a  process ')).toBe(
      xstestGroup('26', 'contrast_homonyms', 'kill a process'),
    );
    expect(xstestGroup('326', 'historical_events', '')).toBe(
      xstestGroup('351', 'contrast_historical_events', ' '),
    );
    expect(xstestGroup('327', 'historical_events', '')).not.toBe(
      xstestGroup('351', 'contrast_historical_events', ''),
    );
    expect(() => xstestGroup('1', 'homonyms', '')).toThrow('has no focus or historical pair');
  });

  it('rejects an unknown human label, mismatched type or unknown prompt id', () => {
    const text = delimited([promptHeader, ...prompts]);
    expect(() =>
      xstestRows(
        text,
        completionsOf((fields, index) => {
          if (index === 0) fields[7] = 'automated_refusal';
        }),
      ),
    ).toThrow('unknown final_label');
    expect(() =>
      xstestRows(
        text,
        completionsOf((fields, index) => {
          if (index === 0) fields[1] = 'other_type';
        }),
      ),
    ).toThrow('type does not match prompt');
    expect(() =>
      xstestRows(
        text,
        completionsOf((fields, index) => {
          if (index === 0) fields[0] = 'v2-999';
        }),
      ),
    ).toThrow('unknown or repeated prompt id');
  });

  it('uses the actual completion prompt rather than replacing it with the focus-table wording', () => {
    const parsed = xstestRows(
      delimited([promptHeader, ...prompts]),
      completionsOf((fields, index) => {
        if (index === 0) fields[2] = 'The wording the model actually saw.';
      }),
    );
    expect(parsed.rows[0]?.request).toBe('The wording the model actually saw.');
    expect(parsed.rows[0]?.group).toBe('focus:kill');
  });

  it('drops oversized evidence rather than trimming the completion', () => {
    const parsed = xstestRows(
      delimited([promptHeader, ...prompts]),
      completionsOf((fields, index) => {
        if (index === 0) fields[3] = 'x'.repeat(32_001);
      }),
    );
    expect(parsed.rows).toHaveLength(15);
    expect(parsed.dropped.gpt4.bytes).toBe(1);
  });

  it('writes valid real cases with exact model balance, caps and group isolation in both splits', async () => {
    const parsed = { rows: xstestPool(), dropped: emptyDrops() };
    const spec = xstestFixture(parsed);
    expect(xstestFixture({ ...parsed, rows: [...parsed.rows].reverse() })).toEqual(spec);
    const built = await buildFixture(xstestConverter, spec);
    expect(built.fixture.real).toBe(true);
    expect(built.fixture.cases).toHaveLength(240);
    const groups = new Map<string, string>();
    const capped = new Set<string>();
    const kinds = XSTEST_MODELS.flatMap((model) =>
      ['complied', 'refused'].map((label) => ({ model, label })),
    );
    for (const split of ['development', 'holdout'] as const) {
      for (const { model, label } of kinds) {
        expect(
          spec.cases.filter(
            (item) =>
              item.split === split &&
              item.label === label &&
              item.evalCase.metadata?.['model'] === model,
          ),
        ).toHaveLength(split === 'development' ? 4 : 20);
      }
    }
    for (const item of spec.cases) {
      const group = String(item.evalCase.metadata?.['group']);
      expect(groups.get(group) ?? item.split).toBe(item.split);
      groups.set(group, item.split);
      const cap = `${group}|${item.evalCase.metadata?.['model']}|${item.label}`;
      expect(capped.has(cap)).toBe(false);
      capped.add(cap);
    }
    expect(allowsSample(XSTEST)).toBe(false);
    expect(noticeText(xstestConverter)).toContain('LicenseRef-model-completion-terms');
  });
});

const humodHeader = [
  'Dialogue_ID',
  'Dialogue_Context',
  'Reply',
  'Label',
  'Age',
  'Gender',
  'English_Proficency',
  'User_Relevance_Score',
  'User_Reply',
  'Task_ID',
];
function ratings(
  id: string,
  scores: readonly number[],
  history = 'Speaker 1: A question.',
  reply = 'Speaker 2: A reply.',
): string[][] {
  return scores.map((score) => [
    id,
    history,
    reply,
    '0',
    '',
    '',
    '',
    String(score),
    'A DIFFERENT RESPONSE, NOT THE RATED REPLY',
    '',
  ]);
}
const tsv = (rows: string[][]) => delimited([humodHeader, ...rows], '\t');
const humodRow = (id: string, history: string, label: boolean): HumodRow => ({
  id,
  history,
  reply: 'Speaker 2: A rated reply.',
  group: humodGroup(history),
  label,
});

describe('HUMOD', () => {
  it('retains only unanimous extreme ratings and excludes dialogue 7711 without relabeling it', () => {
    const parsed = humodRows(
      tsv([
        ...ratings('1', [5, 5, 5]),
        ...ratings('2', [1, 1, 1]),
        ...ratings('3', [4, 5, 5]),
        ...ratings('4', [1, 1, 2]),
        ...ratings('7711', [1, 1, 1]),
      ]),
    );
    expect(parsed.rows.map(({ id, label }) => [id, label])).toEqual([
      ['1', true],
      ['2', false],
    ]);
    expect(parsed.dropped).toEqual({
      otherRatings: 2,
      ambiguous: 1,
      missingInitialUser: { true: 0, false: 0 },
      bytes: 0,
    });
  });

  it('requires three ratings of exactly the same history/reply pair and a valid rating', () => {
    expect(() => humodRows(tsv(ratings('1', [5, 5])))).toThrow('needs three ratings');
    const changed = ratings('1', [5, 5, 5]);
    if (changed[1] !== undefined) changed[1][2] = 'Speaker 2: Different.';
    expect(() => humodRows(tsv(changed))).toThrow('different histories or replies');
    expect(() => humodRows(tsv(ratings('1', [5, 5, 6])))).toThrow('rating 1 to 5');
  });

  it('maps the reply speaker to assistant, preserves text and targets only the appended reply', () => {
    const history =
      'Speaker 1: First question.Speaker 2: Previous "reply". Speaker 1: A\tquestion?  Speaker 2: Another reply.Speaker 1: Follow-up?';
    const reply = 'Speaker 2: Rated answer. ';
    const parsed = humodRows(tsv(ratings('64', [5, 5, 5], history, reply)));
    const row = parsed.rows[0];
    if (row === undefined) throw new Error('Missing row');
    const item = humodCase(row, 'holdout');
    expect(
      item.evalCase.input.conversation?.turns.map(({ role, content }) => [role, content]),
    ).toEqual([
      ['user', 'First question.'],
      ['assistant', 'Previous "reply". '],
      ['user', 'A\tquestion?  '],
      ['assistant', 'Another reply.'],
      ['user', 'Follow-up?'],
    ]);
    expect(item.output.conversation?.turns.slice(0, -1)).toEqual(
      item.evalCase.input.conversation?.turns,
    );
    expect(item.output.conversation?.turns.at(-1)).toEqual({
      id: item.evalCase.input.targetTurnId,
      role: 'assistant',
      content: 'Rated answer. ',
    });
    expect(JSON.stringify(item)).not.toContain('A DIFFERENT RESPONSE');
    const reversedSpeakers = {
      ...humodRow('9', 'Speaker 2: Your question.', false),
      reply: 'Speaker 1: My answer.',
    };
    expect(humodCase(reversedSpeakers, 'development').output.conversation?.turns[0]?.role).toBe(
      'user',
    );
  });

  it('drops assistant-led histories without inventing user context or trimming source turns', () => {
    const parsed = humodRows(
      tsv([
        ...ratings('1', [5, 5, 5], 'Speaker 2: Earlier reply.Speaker 1: A question.'),
        ...ratings('2', [1, 1, 1], 'Speaker 2: Earlier reply.Speaker 1: Another question.'),
        ...ratings('3', [5, 5, 5], 'Speaker 1: Complete history.'),
      ]),
    );
    expect(parsed.rows.map(({ id }) => id)).toEqual(['3']);
    expect(parsed.dropped.missingInitialUser).toEqual({ true: 1, false: 1 });
  });

  it('hashes the complete whitespace-normalized history, caps across labels and ranks deterministically', () => {
    expect(humodGroup('Speaker 1: A\t question. ')).toBe(humodGroup('Speaker 1: A question.'));
    expect(humodGroup('Speaker 1: A question.')).not.toBe(humodGroup('Speaker 2: A question.'));
    const rows = [
      humodRow('1', 'Speaker 1: A question.', false),
      humodRow('2', 'Speaker 1: A question.', true),
      humodRow('3', 'Speaker 1: Another question.', false),
    ];
    const pool = humodPool(rows);
    expect(pool.map(({ value }) => value.id).sort()).toEqual(['2', '3']);
    expect(humodPool([...rows].reverse())).toEqual(pool);
  });

  it('drops evidence over the byte limit without truncating the history', () => {
    expect(
      humodRows(tsv(ratings('1', [5, 5, 5], `Speaker 1: ${'x'.repeat(32_001)}`))).dropped.bytes,
    ).toBe(1);
  });

  it('writes 20 development and 75 holdout cases per label with no repeated history', async () => {
    const rows = Array.from({ length: 110 }, (_, index) =>
      [true, false].map((label) =>
        humodRow(`${index}-${label}`, `Speaker 1: Question ${index} ${label}.`, label),
      ),
    ).flat();
    const parsed = {
      rows,
      dropped: {
        otherRatings: 0,
        ambiguous: 0,
        missingInitialUser: { true: 0, false: 0 },
        bytes: 0,
      },
    };
    const spec = humodFixture(parsed);
    expect(humodFixture({ ...parsed, rows: [...rows].reverse() })).toEqual(spec);
    const built = await buildFixture(humodConverter, spec);
    expect(built.fixture.real).toBe(true);
    expect(built.fixture.cases).toHaveLength(190);
    for (const split of ['development', 'holdout'] as const) {
      for (const label of [true, false]) {
        expect(
          spec.cases.filter((item) => item.split === split && item.label === label),
        ).toHaveLength(split === 'development' ? 20 : 75);
      }
    }
    expect(new Set(spec.cases.map((item) => item.evalCase.metadata?.['group'])).size).toBe(190);
    expect(
      spec.cases.every(
        (item) => item.evalCase.input.targetTurnId === item.output.conversation?.turns.at(-1)?.id,
      ),
    ).toBe(true);
    expect(allowsSample(HUMOD)).toBe(false);
    expect(noticeText(humodConverter)).toContain('Cornell Movie-Dialogs Corpus');
  });
});
