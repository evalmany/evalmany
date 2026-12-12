// The `hotpotqa-v2` conversion with rows made for the test, the committed manifest and sample, and
// the shortcut rules: the old sample must fail them and the new one must pass.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  HOTPOTQA_V2_MAPPING,
  holdsAnswer,
  hotpotFixture,
  hotpotQuestions,
  hotpotqaV2Converter,
  type Pair,
  pairOf,
  poolOf,
  type Question,
  readOldTexts,
} from '../../real/hotpotqa-v2.ts';
import { buildFixture } from '../../real/shared/fixture.ts';
import { rankOf, SEED } from '../../real/shared/selection.ts';
import { contentWords, sharedCount } from '../../real/shared/words.ts';
import { textKey } from '../../real/support.ts';
import { bestBalancedAccuracy, shortcutScores } from './shortcuts.ts';

const RUBRIC = 'Judge the retrieved passages against the question only.';
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// A bridge question whose gold paragraph "Beta" holds the answer, and a gold paragraph "Alpha" that
// does not. Every question has its own answer, so no item of another question holds it.
const question = (id: number, over: Record<string, unknown> = {}) => ({
  id: `q${id}`,
  question: id % 3 === 0 ? `What colour paints widget${id}?` : `What colour is widget${id}?`,
  answer: `zz${id}x`,
  type: id % 5 === 0 ? 'comparison' : 'bridge',
  supporting_facts: {
    title: [`Alpha ${id}`, `Alpha ${id}`, `Beta ${id}`, `Beta ${id}`],
    sent_id: [1, 0, 0, 1],
  },
  context: {
    title: [`Gamma ${id}`, `Beta ${id}`, `Alpha ${id}`],
    sentences: [
      [' Gamma opens. '],
      [` Beta paints it zz${id}x. `, ' Beta ends. '],
      [' Alpha opens. ', ' Alpha confirms. '],
    ],
  },
  ...over,
});

const questionsOf = (count: number) =>
  hotpotQuestions(Array.from({ length: count }, (_, id) => question(id))).rows;
const only = (rows: readonly Question[], id: string) => {
  const found = rows.find((row) => row.id === id);
  if (found === undefined) throw new Error(`no question ${id}`);
  return found;
};
const asPair = (found: Pair | 'noGold' | 'noMatch'): Pair => {
  if (typeof found === 'string') throw new Error(`no pair: ${found}`);
  return found;
};

describe('the questions of the file', () => {
  it('keeps the supporting sentences of each gold paragraph, in the order of the context', () => {
    const [row] = hotpotQuestions([question(1)]).rows;
    expect(row?.items.map(({ text }) => text)).toEqual([
      'Beta 1: Beta paints it zz1x. Beta ends.',
      'Alpha 1: Alpha opens. Alpha confirms.',
    ]);
    expect(row?.answer).toBe('zz1x');
  });

  it('counts the questions it drops: no support, a support sentence that is not there', () => {
    const missing = { ...question(2), supporting_facts: { title: ['Nowhere'], sent_id: [0] } };
    const outOfRange = { ...question(4), supporting_facts: { title: ['Alpha 4'], sent_id: [9] } };
    const parsed = hotpotQuestions([question(1), missing, outOfRange]);
    expect(parsed.dropped).toEqual({ noSupport: 1, badSupportId: 1 });
    expect(parsed.rows.map(({ id }) => id)).toEqual(['q1']);
  });
});

describe('the pair of a question', () => {
  const rows = questionsOf(60);
  const pool = poolOf(rows);

  it('is a gold item that holds the answer and an item of another question that matches it', () => {
    const row = only(rows, 'q7');
    const { pass, fail } = asPair(pairOf(row, pool));
    expect(pass.text).toBe('Beta 7: Beta paints it zz7x. Beta ends.');
    expect(fail.group).not.toBe('q7');
    expect(fail.item.text.toLowerCase()).not.toContain('zz7x');
    expect(Math.abs(fail.item.text.length - pass.text.length)).toBeLessThanOrEqual(
      0.25 * pass.text.length,
    );
    // The same question gives the same pair on every call.
    expect(pairOf(row, pool)).toEqual({ pass, fail });
  });

  it('has no pass item when no gold item holds the answer, or one names a title word of the question', () => {
    const noAnswer = hotpotQuestions([question(1, { answer: 'nowhere' })]).rows[0];
    const titled = hotpotQuestions([question(1, { question: 'What colour is Beta widget1?' })])
      .rows[0];
    for (const row of [noAnswer, titled]) {
      expect(pairOf(row as Question, pool)).toBe('noGold');
    }
  });

  it('takes a pass item that shares 2 content words with the question, but not one that shares 3', () => {
    const asked = (text: string) =>
      hotpotQuestions([question(1, { question: text })]).rows[0] as Question;
    // Two shared words: usable, though no item of the pool shares two words with the question.
    expect(pairOf(asked('Why paints zz1x?'), pool)).toBe('noMatch');
    expect(pairOf(asked('Why ends paints zz1x?'), pool)).toBe('noGold');
  });

  it('finds the answer as words, never inside a longer word', () => {
    expect(holdsAnswer('ham', 'Ham sandwich')).toBe(true);
    expect(holdsAnswer('ham', 'Hamlet is a play.')).toBe(false);
    expect(holdsAnswer('New York', 'He lives in new  york, USA')).toBe(true);
    expect(holdsAnswer('York', 'Newyork')).toBe(false);
    // Too short to be text of the answer.
    expect(holdsAnswer('no', 'no one')).toBe(false);
    expect(holdsAnswer('yes', 'yes')).toBe(false);
    // A short answer in a longer word of the gold item gives no pass item.
    const inside = hotpotQuestions([question(1, { answer: 'zz1' })]).rows[0] as Question;
    expect(pairOf(inside, pool)).toBe('noGold');
  });

  it('has no fail item when the pool holds only items of the question itself', () => {
    const row = only(rows, 'q7');
    expect(pairOf(row, poolOf([row]))).toBe('noMatch');
  });

  it('never takes the fail item from the same question or with the answer, and matches the shared words', () => {
    for (const row of rows.filter(({ type }) => type === 'bridge')) {
      const { pass, fail } = asPair(pairOf(row, pool));
      expect(fail.group).not.toBe(row.id);
      expect(fail.item.text.toLowerCase()).not.toContain(row.answer.toLowerCase());
      expect(pass.text.toLowerCase()).toContain(row.answer.toLowerCase());
      // The fail item shares as many content words with the question as the pass item does.
      const words = contentWords(row.question);
      expect(sharedCount(words, contentWords(fail.item.text))).toBe(
        sharedCount(words, contentWords(pass.text)),
      );
    }
  });
});

describe('the fixture', () => {
  const rows = Array.from({ length: 900 }, (_, id) => question(id));
  const earlier = {
    manifest: 'hotpotqa',
    groups: new Set(Array.from({ length: 50 }, (_, id) => `q${id}`)),
  };

  it('gives each bridge question of fresh data one case with one source, by label and split', async () => {
    const spec = hotpotFixture(hotpotQuestions(rows), RUBRIC, earlier, new Set());
    await buildFixture(hotpotqaV2Converter, spec);
    const groups = spec.cases.map((item) => item.evalCase.metadata?.['group']);
    expect(new Set(groups).size).toBe(groups.length);
    expect(groups.filter((group) => earlier.groups.has(String(group)))).toEqual([]);
    const tally: Record<string, number> = {};
    for (const { split, label } of spec.cases) {
      tally[`${split} ${label}`] = (tally[`${split} ${label}`] ?? 0) + 1;
    }
    expect(tally).toEqual({
      'development true': 30,
      'development false': 30,
      'holdout true': 150,
      'holdout false': 150,
    });
    const texts = spec.cases.map((item) => (item.output.retrievedContexts as string[])[0]);
    expect(new Set(texts).size).toBe(texts.length);
    for (const item of spec.cases) {
      expect(item.output.retrievedContexts).toHaveLength(1);
      expect(item.evalCase.metadata?.['questionType']).toBe('bridge');
      expect(item.evalCase.metadata?.['mapping']).toBe(HOTPOTQA_V2_MAPPING);
      const group = String(item.evalCase.metadata?.['group']);
      const row = only(hotpotQuestions(rows).rows, group);
      const [source] = item.output.retrievedContexts as string[];
      expect(holdsAnswer(row.answer, String(source))).toBe(item.label);
      // A fail source says which question it came from.
      expect(item.evalCase.metadata?.['sourceGroup'] !== undefined).toBe(!item.label);
    }
  });

  it('says what it leaves out and why, and that its status is indicative', () => {
    const spec = hotpotFixture(
      hotpotQuestions([...rows, question(2001, { answer: 'x' })]),
      RUBRIC,
      earlier,
      new Set(),
    );
    const { rules } = spec as unknown as {
      rules: {
        earlier: unknown;
        eligible: number;
        status: string;
        dropped: Record<string, number>;
      };
    };
    expect(rules.earlier).toEqual({ manifest: 'hotpotqa', groupsLeftOut: 50 });
    expect(rules.status).toMatch(/^indicative: .*unrelated/);
    // 900 questions, 50 of them earlier: 170 of the others are comparison questions. Question 2001
    // is a bridge question whose answer of one letter is no text of an item.
    expect(rules.dropped).toMatchObject({ otherType: 170, noGold: 1, noMatch: 0, bytes: 0 });
    // The others have a pair; a text that two of them hold stays in one case.
    expect(rules.dropped['duplicate']).toBeGreaterThan(0);
    expect(rules.eligible + (rules.dropped['duplicate'] ?? 0)).toBe(680);
  });

  it('leaves out the items whose text the first sample holds, and counts them', () => {
    const parsed = hotpotQuestions(rows);
    const without = hotpotFixture(parsed, RUBRIC, earlier, new Set());
    const texts = (spec: typeof without) =>
      spec.cases.flatMap((item) => (item.output.retrievedContexts as string[]).map(textKey));
    // The first sample holds the source of a pass case and the source of a fail case.
    const sourceOf = (label: boolean) =>
      texts({ ...without, cases: without.cases.filter((item) => item.label === label) })[0] ?? '';
    const held = new Set([sourceOf(true), sourceOf(false)]);
    expect(held.size).toBe(2);
    const withHeld = hotpotFixture(parsed, RUBRIC, earlier, held);
    expect(texts(withHeld).filter((text) => held.has(text))).toEqual([]);
    const rules: { dropped: { oldText: number } } = withHeld.rules as never;
    expect(rules.dropped.oldText).toBe(2);
  });
});

describe('the committed conversion', () => {
  const read = async (path: string) => JSON.parse(await readFile(here(path), 'utf8')) as unknown;
  interface Manifest {
    fixtures: {
      rules: { earlier: { manifest: string; groupsLeftOut: number }; status: string };
      cases: { group: string; label: boolean; split: string }[];
    }[];
  }

  it('shares no group with the first HotpotQA set, and gives the label of every case by its rank', async () => {
    const fresh = (await read('../../real/manifests/hotpotqa-v2.json')) as Manifest;
    const first = (await read('../../real/manifests/hotpotqa.json')) as Manifest;
    const [now] = fresh.fixtures;
    const old = new Set(first.fixtures[0]?.cases.map(({ group }) => group));
    expect(now?.rules.earlier).toEqual({ manifest: 'hotpotqa', groupsLeftOut: old.size });
    expect((now?.cases ?? []).filter(({ group }) => old.has(group))).toEqual([]);
    const selection = { dataset: 'hotpotqa', recipe: 'context-relevance', seed: SEED };
    const wrong = (now?.cases ?? []).filter(
      ({ group, label }) => rankOf(selection, `variant|${group}`) < '8' !== label,
    );
    expect(wrong).toEqual([]);
    expect(now?.rules.status).toMatch(/^indicative: /);
  });
});

describe('the committed texts', () => {
  const sourcesOf = async (name: string) => {
    const sample: { cases: { output: { retrievedContexts: string[] } }[] } = JSON.parse(
      await readFile(here(`../../real/samples/${name}/context-relevance.v1.json`), 'utf8'),
    );
    return sample.cases.flatMap(({ output }) => output.retrievedContexts.map(textKey));
  };

  it('hold no source text of the first HotpotQA sample, which the text models read', async () => {
    const old = new Set(await sourcesOf('hotpotqa'));
    expect(old).toEqual(await readOldTexts());
    const now = await sourcesOf('hotpotqa-v2');
    expect(now).toHaveLength(360);
    expect(now.filter((text) => old.has(text))).toEqual([]);
    expect(new Set(now).size).toBe(now.length);
  });
});

describe('the shortcut rules', () => {
  interface Sample {
    cases: {
      evalCase: { input: { question: string } };
      output: { retrievedContexts: string[] };
      label: boolean;
    }[];
  }
  const casesOf = async (name: string) => {
    const sample = (await JSON.parse(
      await readFile(here(`../../real/samples/${name}/context-relevance.v1.json`), 'utf8'),
    )) as Sample;
    return sample.cases.map((item) => ({
      question: item.evalCase.input.question,
      sources: item.output.retrievedContexts,
      pass: item.label,
    }));
  };

  it('find the label of a set that a count or a length gives', () => {
    const labels = [true, false, true, false, true, false];
    expect(bestBalancedAccuracy([2, 4, 2, 4, 2, 4], labels)).toBe(1);
    expect(bestBalancedAccuracy([4, 2, 4, 2, 4, 2], labels)).toBe(1);
    expect(bestBalancedAccuracy([1, 1, 1, 1, 1, 1], labels)).toBe(0.5);
    expect(
      bestBalancedAccuracy([1, 2, 1, 2, 1, 2], [true, true, false, false, true, false]),
    ).toBeLessThan(1);
  });

  it('read the words that the Python test reads', () => {
    expect(contentWords("The Colour of Widget7, zz1x: Beta's 2nd!")).toEqual(
      new Set(['colour', 'widget7', 'zz1x', 'beta', '2nd']),
    );
  });

  it('catch the source count of the first HotpotQA sample', async () => {
    const scores = shortcutScores(await casesOf('hotpotqa'));
    expect(scores['sourceCount']).toBe(1);
    expect(Math.max(...Object.values(scores))).toBe(1);
  });

  // The scores are one file for both languages: `test_shortcuts.py` reads it too. A list of one
  // source has 6 distinct rules: the least, the most and the sum of a rule are one value.
  it.each(['hotpotqa', 'hotpotqa-v2'])(
    'gives each rule on %s the value that both languages pin',
    async (name) => {
      const pinned: Record<string, Record<string, number>> = JSON.parse(
        await readFile(here('../shortcut-scores.json'), 'utf8'),
      );
      const scores = shortcutScores(await casesOf(name));
      expect(Object.keys(scores).sort()).toEqual(Object.keys(pinned[name] ?? {}).sort());
      for (const [rule, accuracy] of Object.entries(scores)) {
        expect(accuracy, `${name} ${rule}`).toBeCloseTo(pinned[name]?.[rule] ?? Number.NaN, 3);
      }
    },
  );

  it('give 60% or less on the 360 cases of hotpotqa-v2, with each rule fitted on those cases', async () => {
    const cases = await casesOf('hotpotqa-v2');
    expect(cases).toHaveLength(360);
    const scores = shortcutScores(cases);
    expect(scores['sourceCount']).toBe(0.5);
    for (const [rule, accuracy] of Object.entries(scores)) {
      expect(accuracy, rule).toBeLessThanOrEqual(0.6);
    }
  });
});
