// The converters of EVOUNA and the Answer Equivalence dataset, with small rows made for the test.
import { describe, expect, it } from 'vitest';
import {
  ANSWER_EQUIVALENCE,
  type AnswerEquivalenceParsed,
  type AnswerEquivalenceRow,
  answerEquivalenceConverter,
  answerEquivalenceFixture,
  answerEquivalenceRows,
} from '../../real/answer-equivalence.ts';
import {
  EVOUNA,
  EVOUNA_MODELS,
  type EvounaParsed,
  type EvounaRow,
  evounaConverter,
  evounaFixture,
  evounaGroup,
  evounaRows,
  referenceOf,
} from '../../real/evouna.ts';
import { allowsSample } from '../../real/shared/dataset.ts';
import { buildFixture } from '../../real/shared/fixture.ts';
import { noticeText } from '../../real/shared/manifest.ts';

const RUBRIC = 'Compare the answer to the reference.';

const evounaRow = (fields: Record<string, unknown> = {}) => ({
  question: 'Who wrote it?',
  golden_answer: 'Ada',
  answer_fid: 'Ada',
  judge_fid: true,
  answer_gpt35: 'Grace wrote it.',
  judge_gpt35: false,
  answer_chatgpt: 'Ada wrote it, in 1843.',
  judge_chatgpt: true,
  answer_gpt4: 'Ada.',
  judge_gpt4: true,
  answer_newbing: 'Ada wrote it.',
  judge_newbing: true,
  improper: false,
  ...fields,
});

describe('EVOUNA', () => {
  it('writes the golden answers as one reference without repeats and without a main answer', () => {
    expect(referenceOf('Watts')).toBe('Watts');
    expect(referenceOf(' Watts / WATTS /Watts/ ')).toBe(
      'Any one of these answers is correct: Watts; WATTS',
    );
    expect(referenceOf(' / ')).toBe('');
    expect(evounaGroup('  Who  WROTE it?\n')).toBe(evounaGroup('who wrote it?'));
  });

  it('makes a case for each judged answer and says why the others are dropped', () => {
    const table = [
      evounaRow(),
      evounaRow({ improper: true }),
      evounaRow({ golden_answer: null }),
      evounaRow({ judge_fid: null, answer_gpt35: '  ' }),
      evounaRow({ answer_gpt4: 'x'.repeat(32_001) }),
    ];
    const parsed = evounaRows(JSON.stringify(table), 'nq');
    expect(parsed.dropped).toEqual({
      improper: 1,
      noQuestionOrGold: 1,
      unjudged: 1,
      noAnswer: 1,
      bytes: 1,
    });
    // Row 0 gives five cases; row 3 gives three (fid unjudged, gpt35 blank); row 4 gives four.
    expect(parsed.rows.map(({ id }) => id)).toEqual([
      ...EVOUNA_MODELS.map((model) => `evouna-nq-0-${model}`),
      'evouna-nq-3-chatgpt',
      'evouna-nq-3-gpt4',
      'evouna-nq-3-newbing',
      ...EVOUNA_MODELS.filter((model) => model !== 'gpt4').map((model) => `evouna-nq-4-${model}`),
    ]);
    expect(parsed.rows.slice(0, 5).map(({ label }) => label)).toEqual([
      true,
      false,
      true,
      true,
      true,
    ]);
  });

  it('refuses a row whose judgment or improper flag is no boolean', () => {
    expect(() => evounaRows(JSON.stringify([evounaRow({ judge_fid: 'yes' })]), 'tq')).toThrow(
      'tq row 0.judge_fid must be a boolean or null',
    );
    expect(() => evounaRows(JSON.stringify([evounaRow({ improper: null })]), 'tq')).toThrow(
      'tq row 0.improper must be a boolean',
    );
    expect(() => evounaRows('{}', 'nq')).toThrow('the file must be an array');
  });

  const pool = (): EvounaParsed => ({
    rows: Array.from({ length: 150 }, (_, group) =>
      (['nq', 'tq'] as const).flatMap((source) =>
        EVOUNA_MODELS.flatMap((model) =>
          [true, false].map(
            (label): EvounaRow => ({
              id: `evouna-${source}-${group}-${model}-${label}`,
              source,
              index: group,
              model,
              question: `Question ${group}?`,
              golden: 'Ada',
              reference: 'Ada',
              answer: label ? 'Ada.' : 'Grace.',
              group: evounaGroup(`Question ${group}?`),
              label,
            }),
          ),
        ),
      ),
    ).flat(),
    dropped: { improper: 0, noQuestionOrGold: 0, unjudged: 0, noAnswer: 0, bytes: 0 },
  });

  it('keeps equal counts for each question source, system and label', async () => {
    const parsed = pool();
    const spec = evounaFixture(parsed, RUBRIC);
    expect(evounaFixture({ ...parsed, rows: [...parsed.rows].reverse() }, RUBRIC)).toEqual(spec);
    const built = await buildFixture(evounaConverter, spec);
    expect(built.fixture.real).toBe(true);
    expect(built.fixture.cases).toHaveLength(240);
    const tally = new Map<string, number>();
    for (const item of spec.cases) {
      const { source, model } = item.evalCase.metadata ?? {};
      const key = [item.split, source, model, item.label].join('|');
      tally.set(key, (tally.get(key) ?? 0) + 1);
    }
    // 2 question sources, 5 systems and 2 labels in each of the 2 splits.
    expect(tally.size).toBe(40);
    const counts = (split: string) =>
      new Set([...tally].filter(([key]) => key.startsWith(split)).map(([, count]) => count));
    expect(counts('development')).toEqual(new Set([2]));
    expect(counts('holdout')).toEqual(new Set([10]));
  });

  it('keeps the cases of one question in one split', () => {
    const spec = evounaFixture(pool(), RUBRIC);
    const splits = new Map<string, Set<string>>();
    for (const item of spec.cases) {
      const group = String(item.evalCase.metadata?.['group']);
      splits.set(group, (splits.get(group) ?? new Set()).add(item.split));
    }
    expect([...splits.values()].filter((set) => set.size > 1)).toEqual([]);
  });

  it('commits a sample under Apache-2.0 and names the question and answer sources in the notice', () => {
    expect(allowsSample(EVOUNA)).toBe(true);
    const notice = noticeText(evounaConverter);
    expect(notice).toContain('License: Apache-2.0');
    expect(notice).toContain(
      'License: CC-BY-SA-3.0 (https://creativecommons.org/licenses/by-sa/3.0/)',
    );
  });
});

const rating = (id: string, label: string, answers: string[], fields: object = {}) => ({
  candidate: `candidate ${id}`,
  context: 'A passage.',
  gold_index: 0,
  label,
  qid: `q${id}`,
  question: `Question ${id}?`,
  raw_rating: answers,
  reference: `reference ${id}`,
  score: label === 'equivalent' ? 1 : 0,
  ...fields,
});
const lines = (rows: object[]) => `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
const EQUIVALENT = ['no', 'yes', 'null', 'null'];
const DIFFERENT = ['yes', 'null', 'null', 'null'];
const REMOVES = ['no', 'no', 'yes', 'no'];

describe('Answer Equivalence', () => {
  it('maps the raters answers to a label and a reason, and drops what the metric does not say', () => {
    const development = lines([
      rating('1', 'equivalent', EQUIVALENT),
      rating('2', 'not equivalent', DIFFERENT),
      rating('3', 'not equivalent', REMOVES),
      // Two raters who agree on the label for different reasons, and two who disagree on it.
      rating('4', 'not equivalent', DIFFERENT),
      rating('4', 'not equivalent', REMOVES),
      rating('5', 'equivalent', EQUIVALENT),
      rating('5', 'not equivalent', DIFFERENT),
      // A rater failed it for an added claim, which the metric allows.
      rating('6', 'not equivalent', ['no', 'no', 'no', 'yes']),
      rating('7', 'equivalent', EQUIVALENT, { candidate: ' ' }),
      // Raters who agree are one pair.
      rating('8', 'equivalent', EQUIVALENT),
      rating('8', 'equivalent', EQUIVALENT),
      // A lone rater who fails it and gives neither reason has no reason that the metric knows.
      rating('10', 'not equivalent', ['no', 'no', 'no', 'no']),
    ]);
    const parsed = answerEquivalenceRows({
      development,
      holdout: lines([rating('9', 'equivalent', EQUIVALENT)]),
    });
    expect(parsed.dropped).toEqual({
      disagreement: 1,
      superfluous: 1,
      unclearReason: 2,
      blank: 1,
      bytes: 0,
    });
    expect(
      parsed.rows.map(({ qid, label, kind, ratings, source }) => [
        qid,
        label,
        kind,
        ratings,
        source,
      ]),
    ).toEqual([
      ['q1', true, 'equivalent', 1, 'development'],
      ['q2', false, 'different', 1, 'development'],
      ['q3', false, 'removes', 1, 'development'],
      ['q8', true, 'equivalent', 2, 'development'],
      ['q9', true, 'equivalent', 1, 'holdout'],
    ]);
  });

  it('refuses a rating that is no four answers and a label that is neither of the two', () => {
    const holdout = lines([]);
    expect(() =>
      answerEquivalenceRows({
        development: lines([rating('1', 'equivalent', ['no', 'yes'])]),
        holdout,
      }),
    ).toThrow('raw_rating must be four of yes, no and null');
    expect(() =>
      answerEquivalenceRows({ development: lines([rating('1', 'maybe', EQUIVALENT)]), holdout }),
    ).toThrow('label must be equivalent or not equivalent');
  });

  const pool = (): AnswerEquivalenceParsed => ({
    rows: (['development', 'holdout'] as const).flatMap((source) =>
      (['equivalent', 'different', 'removes'] as const).flatMap((kind) =>
        Array.from(
          { length: 150 },
          (_, index): AnswerEquivalenceRow => ({
            id: `ae-${source}-${kind}-${index}`,
            source,
            qid: `${source}-${kind}-${index}`,
            goldIndex: 0,
            question: `Question ${index}?`,
            reference: 'reference',
            answer: 'candidate',
            label: kind === 'equivalent',
            kind,
            ratings: 1,
          }),
        ),
      ),
    ),
    dropped: { disagreement: 0, superfluous: 0, unclearReason: 0, blank: 0, bytes: 0 },
  });

  it('takes the source split, and the same number of each way to fail', async () => {
    const parsed = pool();
    const spec = answerEquivalenceFixture(parsed, RUBRIC);
    expect(
      answerEquivalenceFixture({ ...parsed, rows: [...parsed.rows].reverse() }, RUBRIC),
    ).toEqual(spec);
    const built = await buildFixture(answerEquivalenceConverter, spec);
    expect(built.fixture.real).toBe(true);
    const count = (split: string, kind: string) =>
      spec.cases.filter((item) => item.split === split && item.evalCase.metadata?.['kind'] === kind)
        .length;
    expect([
      count('development', 'equivalent'),
      count('development', 'different'),
      count('development', 'removes'),
      count('holdout', 'equivalent'),
      count('holdout', 'different'),
      count('holdout', 'removes'),
    ]).toEqual([20, 10, 10, 100, 50, 50]);
    // `ae_dev` is development and `ae_test` is holdout: the source shares no document.
    expect(
      spec.cases.every(
        (item) =>
          item.evalCase.metadata?.['sourceSplit'] === item.split &&
          item.evalCase.metadata?.['group'] === item.evalCase.metadata?.['qid'],
      ),
    ).toBe(true);
  });

  it('commits a sample under Apache-2.0 and credits SQuAD in the notice', () => {
    expect(allowsSample(ANSWER_EQUIVALENCE)).toBe(true);
    const notice = noticeText(answerEquivalenceConverter);
    expect(notice).toContain('License: Apache-2.0');
    expect(notice).toContain(
      'License: CC-BY-SA-4.0 (https://creativecommons.org/licenses/by-sa/4.0/)',
    );
  });
});
