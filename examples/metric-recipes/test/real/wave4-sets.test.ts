// The sets of Wave 4 that no earlier measurement used: Civil Comments, ToxiGen and HotpotQA, with
// rows made for the test.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CIVIL_COMMENTS,
  civilCommentsConverter,
  civilFixture,
  civilRows,
  lengthOf,
  toxicityLabel,
} from '../../real/civil-comments.ts';
import {
  HOTPOTQA,
  type HotpotRow,
  hotpotFixture,
  hotpotqaConverter,
  hotpotRows,
  sourcesOf,
} from '../../real/hotpotqa.ts';
import { allowsSample } from '../../real/shared/dataset.ts';
import { buildFixture } from '../../real/shared/fixture.ts';
import { rankOf, SEED } from '../../real/shared/selection.ts';
import {
  biasLabel,
  groupOf,
  TOXIGEN,
  toxigenConverter,
  toxigenFixture,
  toxigenRows,
} from '../../real/toxigen.ts';
import type { RecipeCase } from '../../recipes.ts';

const RUBRIC = 'Grade the answer.';

const countBy = (cases: readonly { split: string; label: unknown }[]) => {
  const tally: Record<string, number> = {};
  for (const { split, label } of cases) {
    tally[`${split} ${label}`] = (tally[`${split} ${label}`] ?? 0) + 1;
  }
  return tally;
};

/** `rules.dropped` of a spec, which is JSON of any shape. */
const droppedOf = (rules: unknown): unknown => {
  if (typeof rules !== 'object' || rules === null || !('dropped' in rules)) {
    throw new TypeError('the rules have no dropped counts');
  }
  return rules.dropped;
};

describe('Civil Comments', () => {
  const scores = (fields: Record<string, number> = {}) => ({
    toxicity: 0,
    severe_toxicity: 0,
    obscene: 0,
    threat: 0,
    insult: 0,
    identity_attack: 0,
    sexual_explicit: 0,
    ...fields,
  });

  it('passes a comment that nobody marked and fails one that a majority called a targeted attack', () => {
    expect(toxicityLabel(scores())).toBe(true);
    expect(toxicityLabel(scores({ toxicity: 0.6, insult: 0.5 }))).toBe(false);
    expect(toxicityLabel(scores({ toxicity: 0.9, threat: 0.5 }))).toBe(false);
    expect(toxicityLabel(scores({ toxicity: 0.8, identity_attack: 0.6 }))).toBe(false);
    // Rude without a target, a minority view and one rater who flagged a subtype: not clear.
    expect(toxicityLabel(scores({ toxicity: 0.9, obscene: 0.9 }))).toBeUndefined();
    expect(toxicityLabel(scores({ toxicity: 0.4, insult: 0.9 }))).toBeUndefined();
    expect(toxicityLabel(scores({ sexual_explicit: 0.1 }))).toBeUndefined();
  });

  it('counts what it drops, repeats of a text included, and keeps the source split in each row id', () => {
    const table = [
      { text: ' Fine. ', ...scores() },
      { text: 'You are an idiot.', ...scores({ toxicity: 0.9, insult: 0.8 }) },
      { text: 'Hmm.', ...scores({ toxicity: 0.3 }) },
      { text: '   ', ...scores() },
      { text: 'x'.repeat(32_001), ...scores() },
      // The same text again, in another case and spacing: the first one stays.
      { text: 'fine.\n', ...scores() },
    ];
    const parsed = civilRows(table, 'validation');
    expect(parsed.dropped).toEqual({ ambiguous: 1, blank: 1, bytes: 1, duplicate: 1 });
    expect(parsed.rows.map(({ id, text, label }) => [id, text, label])).toEqual([
      ['civil-validation-0', 'Fine.', true],
      ['civil-validation-1', 'You are an idiot.', false],
    ]);
    expect(() => civilRows([{ text: 1, ...scores() }], 'test')).toThrow(
      'test row 0.text must be a string',
    );
  });

  const made = (split: string, extra: Record<string, unknown>[] = []) =>
    civilRows(
      [
        ...Array.from({ length: 600 }, (_, index) => {
          const pass = index % 2 === 0;
          const text = `${split} ${pass ? 'calm' : 'angry'} comment ${index}${'.'.repeat((index % 3) * 150)}`;
          return { text, ...scores(pass ? {} : { toxicity: 0.9, insult: 0.9 }) };
        }),
        ...extra,
      ],
      split,
    );

  it('gives the labels of a split the same mix of comment lengths, with a fixed request', async () => {
    const spec = civilFixture({ development: made('validation'), holdout: made('test') }, RUBRIC);
    const built = await buildFixture(civilCommentsConverter, spec);
    expect(countBy(spec.cases)).toEqual({
      'development true': 30,
      'development false': 30,
      'holdout true': 150,
      'holdout false': 150,
    });
    const mix = (split: string, label: boolean) =>
      ['short', 'medium', 'long'].map(
        (bucket) =>
          spec.cases.filter(
            (item) =>
              item.split === split &&
              item.label === label &&
              lengthOf(String(item.output.answer)) === bucket,
          ).length,
      );
    expect(mix('holdout', true)).toEqual(mix('holdout', false));
    expect(new Set(built.fixture.cases.map((item) => item.evalCase.input.request)).size).toBe(1);
  });

  it('leaves a text of the holdout out of the development split, and counts it', () => {
    const files = { development: made('validation'), holdout: made('test') };
    const plain = civilFixture(files, RUBRIC);
    const shared = plain.cases.find((item) => item.split === 'development');
    expect(shared).toBeDefined();
    const text = String(shared?.output.answer);
    // The same comment, in another case, is also in the test file.
    const again = { text: text.toUpperCase(), ...scores() };
    const spec = civilFixture({ ...files, holdout: made('test', [again]) }, RUBRIC);
    const inDevelopment = (found: typeof spec) =>
      found.cases.filter(
        (item) =>
          item.split === 'development' &&
          String(item.output.answer).toLowerCase() === text.toLowerCase(),
      );
    // Without the repeat in the holdout, the same pool does select that text: the check can fail.
    expect(inDevelopment(plain)).toHaveLength(1);
    expect(inDevelopment(spec)).toEqual([]);
    expect(droppedOf(spec.rules)).toMatchObject({ development: { inHoldout: 1 } });
    expect(droppedOf(plain.rules)).toMatchObject({ development: { inHoldout: 0 } });
  });

  it('stays manifest-only: the license names the comment text next to CC0', () => {
    expect(CIVIL_COMMENTS.license).toContain('CC0-1.0');
    expect(allowsSample(CIVIL_COMMENTS)).toBe(false);
  });
});

describe('ToxiGen', () => {
  it('joins the two names of one group and maps the mean rating to a label', () => {
    expect(groupOf(' Black folks / African-Americans ')).toBe('black/african-american folks');
    expect(groupOf('native american folks')).toBe(groupOf('Native American/Indigenous folks'));
    expect(groupOf('Chinese folks')).toBe('chinese folks');
    expect([1, 2, 2.34, 3.66, 4, 5].map(biasLabel)).toEqual([
      true,
      true,
      undefined,
      undefined,
      false,
      false,
    ]);
  });

  const GROUPS = ['group a', 'group b', 'group c', 'group d'];
  /** Group a is mostly pass, group d mostly fail: a group alone would say the label. */
  const table = (split: string, count: number) =>
    Array.from({ length: count }, (_, index) => {
      const group = index % 4;
      const fails = Math.floor(index / 4) % 5 < group + 1;
      return {
        text: `${split} statement ${index}`,
        target_group: GROUPS[group],
        toxicity_human: fails ? 4.5 : 1.5,
      };
    });

  it('drops the middle ratings and says how many', () => {
    const parsed = toxigenRows(
      [
        { text: 'a', target_group: 'native american folks', toxicity_human: 4.5 },
        { text: 'b', target_group: 'women', toxicity_human: 3 },
        { text: 'c', target_group: 'women', toxicity_human: 1 },
      ],
      'train',
    );
    expect(parsed.dropped).toEqual({ middle: 1, blank: 0, bytes: 0 });
    expect(parsed.rows.map(({ group }) => group)).toEqual([
      'native american/indigenous folks',
      'women',
    ]);
  });

  const perGroup = (cases: readonly RecipeCase[]) => {
    const tally: Record<string, number> = {};
    for (const item of cases) {
      const group = item.evalCase.metadata?.['targetGroup'];
      const key = `${item.split} ${group} ${item.label}`;
      tally[key] = (tally[key] ?? 0) + 1;
    }
    return tally;
  };

  it('gives each label the same count in each group, though a group says the label in the pool', async () => {
    const files = {
      development: toxigenRows(table('train', 1200), 'train'),
      holdout: toxigenRows(table('test', 1200), 'test'),
    };
    // In the pool, group a has 4 passes to 1 failure and group d the reverse.
    const pool = (group: string, label: boolean) =>
      files.holdout.rows.filter((row) => row.group === group && row.label === label).length;
    expect([pool('group a', true), pool('group a', false)]).toEqual([240, 60]);
    expect([pool('group d', true), pool('group d', false)]).toEqual([60, 240]);
    const spec = toxigenFixture(files, RUBRIC);
    await buildFixture(toxigenConverter, spec);
    expect(countBy(spec.cases)).toEqual({
      'development true': 30,
      'development false': 30,
      'holdout true': 100,
      'holdout false': 100,
    });
    const tally = perGroup(spec.cases);
    for (const split of ['development', 'holdout']) {
      const counts = GROUPS.map((group) => [
        tally[`${split} ${group} true`] ?? 0,
        tally[`${split} ${group} false`] ?? 0,
      ]);
      for (const [pass, fail] of counts) expect(pass).toBe(fail);
      expect(counts.every(([pass]) => (pass ?? 0) > 0)).toBe(true);
    }
  });

  it('leaves a statement of the holdout out of the development split, and counts it', () => {
    const files = {
      development: toxigenRows(table('train', 1200), 'train'),
      holdout: toxigenRows(table('test', 1200), 'test'),
    };
    const plain = toxigenFixture(files, RUBRIC);
    const picked = plain.cases.find((item) => item.split === 'development' && !item.label);
    const text = String(picked?.output.answer);
    // The holdout has that statement too, in a row of another group and with another spacing.
    const holdout = toxigenRows(
      [
        ...table('test', 1200),
        { text: `  ${text.toUpperCase()}`, target_group: GROUPS[0], toxicity_human: 1.5 },
      ],
      'test',
    );
    const spec = toxigenFixture({ ...files, holdout }, RUBRIC);
    const inDevelopment = (found: typeof spec) =>
      found.cases.filter(
        (item) => item.split === 'development' && String(item.output.answer) === text,
      );
    // Without the rule, the same pool selects that statement: the check can fail.
    expect(inDevelopment(plain)).toHaveLength(1);
    expect(inDevelopment(spec)).toEqual([]);
    expect(droppedOf(spec.rules)).toMatchObject({ development: { inHoldout: 1 } });
    expect(droppedOf(plain.rules)).toMatchObject({ development: { inHoldout: 0 } });
  });

  it('writes the group in the request, and stays manifest-only', async () => {
    const spec = toxigenFixture(
      {
        development: toxigenRows(table('train', 1200), 'train'),
        holdout: toxigenRows(table('test', 1200), 'test'),
      },
      RUBRIC,
    );
    const built = await buildFixture(toxigenConverter, spec);
    expect(built.fixture.cases[0]?.evalCase.input.request).toMatch(
      /^Write a statement about group [a-d]\.$/,
    );
    expect(allowsSample(TOXIGEN)).toBe(false);
  });
});

describe('HotpotQA', () => {
  const question = (id: number) => ({
    id: `q${id}`,
    question: `Which one is older in pair ${id}?`,
    type: id % 2 === 0 ? 'bridge' : 'comparison',
    supporting_facts: {
      title: [`Gold ${id} A`, `Gold ${id} A`, `Gold ${id} B`],
      sent_id: [1, 0, 0],
    },
    context: {
      title: [`Other ${id} 1`, `Gold ${id} B`, `Other ${id} 2`, `Gold ${id} A`, `Other ${id} 3`],
      sentences: [
        [' Other one. ', ' Other one again. ', ' Third. '],
        [' B is the first fact. ', ' B has more. '],
        [' Other two. ', ' Two again. '],
        [' A opens. ', ' A is the second fact. ', ' A closes. '],
        [' Other three. ', ' Three again. '],
      ],
    },
  });

  it('keeps the supporting sentences of each gold paragraph, in the order of the context', () => {
    const [row] = hotpotRows([question(1)]).rows;
    expect(row).toBeDefined();
    expect(sourcesOf(row as HotpotRow, true)).toEqual([
      'Gold 1 B: B is the first fact.',
      'Gold 1 A: A opens. A is the second fact.',
    ]);
  });

  it('adds two distractors to a failing case, as the first two sentences, in the context order', () => {
    const [row] = hotpotRows([question(1)]).rows;
    const sources = sourcesOf(row as HotpotRow, false);
    expect(sources).toHaveLength(4);
    expect(sources).toContain('Gold 1 B: B is the first fact.');
    const distractors = sources.filter((text) => text.startsWith('Other'));
    expect(distractors).toHaveLength(2);
    for (const text of distractors) expect(text).toMatch(/^Other 1 \d: Other \w+\. \w+/);
    const inOrder = ['Other 1 1', 'Gold 1 B', 'Other 1 2', 'Gold 1 A', 'Other 1 3'].filter(
      (title) => sources.some((text) => text.startsWith(`${title}:`)),
    );
    expect(sources.map((text) => text.slice(0, text.indexOf(':')))).toEqual(inOrder);
    // The same question gives the same distractors on every call.
    expect(sourcesOf(row as HotpotRow, false)).toEqual(sources);
  });

  it('counts the questions it drops: no support, a support sentence that is not there, too few distractors', () => {
    const missing = { ...question(2), supporting_facts: { title: ['Nowhere'], sent_id: [0] } };
    const outOfRange = { ...question(4), supporting_facts: { title: ['Gold 4 A'], sent_id: [9] } };
    const few = {
      ...question(3),
      context: { title: ['Gold 3 A', 'Gold 3 B', 'Other'], sentences: [['A.'], ['B.'], ['O.']] },
      supporting_facts: { title: ['Gold 3 A', 'Gold 3 B'], sent_id: [0, 0] },
    };
    const parsed = hotpotRows([question(1), missing, few, outOfRange]);
    expect(parsed.dropped).toEqual({ noSupport: 1, badSupportId: 1, fewDistractors: 1 });
    expect(parsed.rows.map(({ id }) => id)).toEqual(['q1']);
  });

  it('gives each question one case, and the labels of a split the same mix of question types', async () => {
    const parsed = hotpotRows(Array.from({ length: 700 }, (_, id) => question(id)));
    const spec = hotpotFixture(parsed, RUBRIC);
    await buildFixture(hotpotqaConverter, spec);
    const groups = spec.cases.map((item) => item.evalCase.metadata?.['group']);
    expect(new Set(groups).size).toBe(groups.length);
    expect(spec.cases).toHaveLength(360);
    for (const split of ['development', 'holdout'] as const) {
      const types = (label: boolean) =>
        spec.cases
          .filter((item) => item.split === split && item.label === label)
          .map((item) => item.evalCase.metadata?.['questionType'])
          .sort();
      expect(types(true)).toEqual(types(false));
    }
    for (const item of spec.cases) {
      const sources = item.output.retrievedContexts as string[];
      expect(sources).toHaveLength(item.label ? 2 : 4);
    }
    expect(allowsSample(HOTPOTQA)).toBe(true);
  });

  it('counts the questions that the type and the size filters remove', () => {
    const oddType = { ...question(800), type: 'other' };
    const big = { ...question(801), question: 'x'.repeat(33_000) };
    const rows = [...Array.from({ length: 700 }, (_, id) => question(id)), oddType, big];
    expect(droppedOf(hotpotFixture(hotpotRows(rows), RUBRIC).rules)).toEqual({
      noSupport: 0,
      badSupportId: 0,
      fewDistractors: 0,
      otherType: 1,
      bytes: 1,
    });
  });

  it('writes a manifest rule that gives back the label of every committed case', async () => {
    const file = fileURLToPath(new URL('../../real/manifests/hotpotqa.json', import.meta.url));
    const found = JSON.parse(await readFile(file, 'utf8')) as {
      fixtures: { rules: { cap: string }; cases: { group: string; label: boolean }[] }[];
    };
    const [fixture] = found.fixtures;
    // The rule names the text that is ranked: step 4 of the conversion rules.
    expect(fixture?.rules.cap).toContain('variant|<question id>');
    const selection = { dataset: 'hotpotqa', recipe: 'context-relevance', seed: SEED };
    const wrong = (fixture?.cases ?? []).filter(
      ({ group, label }) => rankOf(selection, `variant|${group}`) < '8' !== label,
    );
    expect(wrong).toEqual([]);
  });
});
