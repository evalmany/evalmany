import { describe, expect, it } from 'vitest';
import { rankOf, type Selection } from '../../real/shared/selection.ts';
import {
  apportion,
  clip,
  jsonLines,
  numberAt,
  recordOf,
  type Stratified,
  selectBalanced,
  stringAt,
} from '../../real/support.ts';
import type { Split } from '../../recipes.ts';

const selection: Selection = { dataset: 'demo', recipe: 'demo', seed: 'test' };

/** A candidate whose value is nothing: the selection reads the id, group, label, stratum and split. */
function item(
  id: string,
  group: string,
  label: string,
  stratum = 'all',
  split?: Split,
): Stratified<null> {
  return { id, group, label, stratum, split, value: null };
}

/** `count` items for each of the labels, one group each, in a stratum of a split that the source fixes. */
function fixed(
  prefix: string,
  split: Split,
  stratum: string,
  labels: Record<string, number>,
): Stratified<null>[] {
  return Object.entries(labels).flatMap(([label, count]) =>
    Array.from({ length: count }, (_, index) => {
      const name = `${prefix}-${stratum}-${label}-${index}`;
      return item(name, name, label, stratum, split);
    }),
  );
}

const counts = (items: readonly Stratified[], by: (item: Stratified) => string) => {
  const result: Record<string, number> = {};
  for (const one of items) result[by(one)] = (result[by(one)] ?? 0) + 1;
  return result;
};

describe('apportion', () => {
  it('shares in proportion to the weights', () => {
    expect(apportion(6, [3, 2, 1], [9, 9, 9])).toEqual([3, 2, 1]);
    expect(apportion(7, [6, 4], [9, 9])).toEqual([4, 3]);
  });

  it('passes the share of a full stratum on to the others', () => {
    expect(apportion(5, [1, 1], [1, 9])).toEqual([1, 4]);
  });

  it('gives a tie to the first stratum, and nothing to a stratum without weight', () => {
    expect(apportion(1, [2, 2], [1, 1])).toEqual([1, 0]);
    expect(apportion(2, [0, 1], [5, 5])).toEqual([0, 2]);
  });

  it('throws when the limits cannot hold the total', () => {
    expect(() => apportion(3, [1, 1], [1, 1])).toThrow(RangeError);
    expect(() => apportion(3, [1, 1], [1, 1])).toThrow('do not fit');
  });
});

describe('selectBalanced', () => {
  const perLabel = { development: { fail: 4, pass: 4 }, holdout: { fail: 10, pass: 10 } };

  it('takes the counts of each label in each split, the first by rank', () => {
    const candidates = [
      ...fixed('d', 'development', 'all', { fail: 9, pass: 9 }),
      ...fixed('h', 'holdout', 'all', { fail: 30, pass: 30 }),
    ];
    const picked = selectBalanced(selection, candidates, { perLabel });
    for (const split of ['development', 'holdout'] as const) {
      expect(counts(picked[split], (one) => String(one.label))).toEqual(perLabel[split]);
      const pool = candidates.filter((one) => one.split === split);
      for (const label of ['fail', 'pass']) {
        const first = pool
          .filter((one) => one.label === label)
          .map(({ id }) => id)
          .sort((a, b) => (rankOf(selection, a) < rankOf(selection, b) ? -1 : 1))
          .slice(0, perLabel[split][label as 'fail']);
        expect(
          picked[split]
            .filter((one) => one.label === label)
            .map(({ id }) => id)
            .sort(),
        ).toEqual(first.sort());
      }
    }
  });

  it('puts the cases of a split in rank order and never repeats an item', () => {
    const candidates = [
      ...fixed('d', 'development', 'all', { fail: 9, pass: 9 }),
      ...fixed('h', 'holdout', 'all', { fail: 30, pass: 30 }),
    ];
    const picked = selectBalanced(selection, candidates, { perLabel }).holdout;
    const ranks = picked.map(({ id }) => rankOf(selection, id));
    expect(ranks).toEqual([...ranks].sort());
    expect(new Set(picked.map(({ id }) => id)).size).toBe(picked.length);
  });

  it('does not depend on the order of the candidates', () => {
    const candidates = [
      ...fixed('d', 'development', 'x', { fail: 9, pass: 9 }),
      ...fixed('d', 'development', 'y', { fail: 9, pass: 9 }),
      ...fixed('h', 'holdout', 'x', { fail: 30, pass: 30 }),
      ...fixed('h', 'holdout', 'y', { fail: 20, pass: 30 }),
    ];
    const forward = selectBalanced(selection, candidates, { perLabel });
    const backward = selectBalanced(selection, [...candidates].reverse(), { perLabel });
    expect(backward.holdout.map(({ id }) => id)).toEqual(forward.holdout.map(({ id }) => id));
    expect(backward.development.map(({ id }) => id)).toEqual(
      forward.development.map(({ id }) => id),
    );
  });

  it('changes with the seed, the recipe and the dataset', () => {
    const open = Array.from({ length: 60 }, (_, group) => [
      item(`g${group}-f`, `g${group}`, 'fail'),
      item(`g${group}-p`, `g${group}`, 'pass'),
    ]).flat();
    const holdout = (chosen: Selection) =>
      selectBalanced(chosen, open, { perLabel }).holdout.map(({ id }) => id);
    const base = holdout(selection);
    for (const other of [
      { ...selection, seed: 'another-seed' },
      { ...selection, recipe: 'other-recipe' },
      { ...selection, dataset: 'other-set' },
    ]) {
      expect(holdout(other)).not.toEqual(base);
    }
  });

  it('gives each label the same mix of strata', () => {
    // Failing items are rare in `y`: the passing items copy that mix instead of their own.
    const candidates = [
      ...fixed('d', 'development', 'x', { fail: 9, pass: 9 }),
      ...fixed('h', 'holdout', 'x', { fail: 30, pass: 100 }),
      ...fixed('h', 'holdout', 'y', { fail: 10, pass: 100 }),
    ];
    const picked = selectBalanced(selection, candidates, { perLabel }).holdout;
    const mix = (label: string) =>
      counts(
        picked.filter((one) => one.label === label),
        (one) => one.stratum,
      );
    expect(mix('fail')).toEqual(mix('pass'));
    expect(mix('fail')['y']).toBeLessThan(mix('fail')['x'] ?? 0);
  });

  it('names the stratum that cannot fill its share', () => {
    const candidates = [
      ...fixed('d', 'development', 'x', { fail: 9, pass: 9 }),
      ...fixed('h', 'holdout', 'x', { fail: 5, pass: 100 }),
    ];
    expect(() => selectBalanced(selection, candidates, { perLabel })).toThrow(
      'holdout of demo cannot take 10 "fail" items',
    );
  });

  describe('with a cap per group over all labels', () => {
    // Stratum a: two groups with failing items only, two with passing items only, two with both.
    // The cap lets each group give one item, so all six groups are needed for 3 + 3 items.
    function tight(): Stratified<null>[] {
      const group = (name: string, stratum: string, labels: readonly string[]) =>
        labels.flatMap((label) =>
          [1, 2].map((n) => item(`${name}-${label}${n}`, name, label, stratum, 'holdout')),
        );
      return [
        ...group('a1', 'a', ['fail']),
        ...group('a2', 'a', ['fail']),
        ...group('a3', 'a', ['pass']),
        ...group('a4', 'a', ['pass']),
        ...group('a5', 'a', ['fail', 'pass']),
        ...group('a6', 'a', ['fail', 'pass']),
        ...group('b1', 'b', ['fail']),
        ...group('b2', 'b', ['pass']),
        ...group('b3', 'b', ['fail', 'pass']),
        ...group('b4', 'b', ['fail', 'pass']),
        ...fixed('d', 'development', 'a', { fail: 9, pass: 9 }),
      ];
    }
    const rules = {
      perLabel: { development: { fail: 4, pass: 4 }, holdout: { fail: 5, pass: 5 } },
      capPerGroup: 1,
    };

    it('uses every group once when the counts need them all, for any seed', () => {
      for (let seed = 0; seed < 40; seed += 1) {
        const picked = selectBalanced({ ...selection, seed: `s${seed}` }, tight(), rules).holdout;
        expect(counts(picked, (one) => String(one.label))).toEqual({ fail: 5, pass: 5 });
        expect(new Set(picked.map(({ group }) => group)).size).toBe(10);
        expect(
          counts(
            picked.filter((one) => one.label === 'fail'),
            (one) => one.stratum,
          ),
        ).toEqual({
          a: 3,
          b: 2,
        });
      }
    });

    it('keeps the limit on a group that has items of several labels', () => {
      const picked = selectBalanced(selection, tight(), rules).holdout;
      const byGroup = counts(picked, (one) => one.group);
      expect(Math.max(...Object.values(byGroup))).toBe(1);
    });

    it('forces no group of one label when the counts leave room', () => {
      // 31 groups can give a failing item, 60 a passing one. One group has a failing item only, but
      // 5 + 5 items leave room: the selection is the plain one, the first items of each label by rank.
      const group = (name: string, labels: readonly string[]) =>
        labels.map((label) => item(`${name}-${label}`, name, label, 'a', 'holdout'));
      const loose = [
        ...Array.from({ length: 30 }, (_, n) => group(`both${n}`, ['fail', 'pass'])).flat(),
        ...Array.from({ length: 30 }, (_, n) => group(`pass${n}`, ['pass'])).flat(),
        ...group('failOnly', ['fail']),
        ...fixed('d', 'development', 'a', { fail: 9, pass: 9 }),
      ];
      let without = 0;
      for (let seed = 0; seed < 40; seed += 1) {
        const chosen = { ...selection, seed: `s${seed}` };
        const byRank = (label: string, taken: ReadonlySet<string>) =>
          loose
            .filter(
              (one) => one.split === 'holdout' && one.label === label && !taken.has(one.group),
            )
            .sort((a, b) => (rankOf(chosen, a.id) < rankOf(chosen, b.id) ? -1 : 1))
            .slice(0, 5);
        const fails = byRank('fail', new Set());
        const passes = byRank('pass', new Set(fails.map(({ group: name }) => name)));
        const picked = selectBalanced(chosen, loose, rules).holdout;
        expect(picked.map(({ id }) => id).sort()).toEqual(
          [...fails, ...passes].map(({ id }) => id).sort(),
        );
        if (!picked.some(({ group: name }) => name === 'failOnly')) without += 1;
      }
      // The test would pass if the group were always taken: it is left out for most seeds.
      expect(without).toBeGreaterThan(20);
    });
  });

  describe('with a cap per group and label', () => {
    const many = () => [
      ...Array.from({ length: 6 }, (_, n) =>
        item(`h-f${n}`, `g${n % 3}`, 'fail', 'all', 'holdout'),
      ),
      ...Array.from({ length: 6 }, (_, n) =>
        item(`h-p${n}`, `g${n % 3}`, 'pass', 'all', 'holdout'),
      ),
      ...fixed('d', 'development', 'all', { fail: 9, pass: 9 }),
    ];

    it('lets a group give that many items of each label', () => {
      const rules = {
        perLabel: { development: { fail: 4, pass: 4 }, holdout: { fail: 6, pass: 6 } },
        capPerGroupAndLabel: 2,
      };
      // 3 groups x 2 items = 6 of each label at most.
      const picked = selectBalanced(selection, many(), rules).holdout;
      expect(counts(picked, (one) => one.group)).toEqual({ g0: 4, g1: 4, g2: 4 });
    });

    it('refuses a count that the cap leaves out of reach', () => {
      const rules = {
        perLabel: { development: { fail: 4, pass: 4 }, holdout: { fail: 3, pass: 3 } },
        capPerGroupAndLabel: 1,
      };
      expect(counts(selectBalanced(selection, many(), rules).holdout, (one) => one.group)).toEqual({
        g0: 2,
        g1: 2,
        g2: 2,
      });
      expect(() =>
        selectBalanced(selection, many(), {
          ...rules,
          perLabel: { ...rules.perLabel, holdout: { fail: 4, pass: 4 } },
        }),
      ).toThrow(RangeError);
    });
  });

  it('gives a group to one split when the source fixes none', () => {
    const open = Array.from({ length: 40 }, (_, group) => [
      item(`g${group}-f`, `g${group}`, 'fail'),
      item(`g${group}-p`, `g${group}`, 'pass'),
    ]).flat();
    const picked = selectBalanced(selection, open, {
      perLabel: { development: { fail: 5, pass: 5 }, holdout: { fail: 20, pass: 20 } },
    });
    const development = new Set(picked.development.map(({ group }) => group));
    const holdout = new Set(picked.holdout.map(({ group }) => group));
    expect([...development].filter((group) => holdout.has(group))).toEqual([]);
    expect(picked.development).toHaveLength(10);
    expect(picked.holdout).toHaveLength(40);
  });

  it('keeps a group in the split that the source fixes', () => {
    const candidates = [
      ...fixed('d', 'development', 'all', { fail: 9, pass: 9 }),
      ...fixed('h', 'holdout', 'all', { fail: 30, pass: 30 }),
    ];
    const picked = selectBalanced(selection, candidates, { perLabel });
    expect(picked.development.every(({ id }) => id.startsWith('d-'))).toBe(true);
    expect(picked.holdout.every(({ id }) => id.startsWith('h-'))).toBe(true);
  });

  it('refuses bad rules and bad candidates with a message that names the value', () => {
    const candidates = fixed('h', 'holdout', 'all', { fail: 30, pass: 30 });
    const bad = (rules: unknown) => () => selectBalanced(selection, candidates, rules as never);
    expect(bad({ perLabel: { development: { fail: -1 }, holdout: { fail: 1 } } })).toThrow(
      'rules.perLabel.development must give an integer of at least 0 for "fail", got -1',
    );
    expect(bad({ perLabel: { development: { fail: 0 }, holdout: { fail: 1 } } })).toThrow(
      'rules.perLabel.development asks for no item',
    );
    expect(bad({ perLabel, capPerGroup: 0 })).toThrow(
      'rules.capPerGroup must be an integer of at least 1, got 0',
    );
    expect(() =>
      selectBalanced(selection, [item('x', '', 'fail'), ...candidates], { perLabel }),
    ).toThrow('the group of x must be a nonblank string');
    expect(() =>
      selectBalanced(selection, [item('x', 'g', 'fail', ''), ...candidates], { perLabel }),
    ).toThrow('the stratum of x must be a nonblank string');
    expect(() =>
      selectBalanced(selection, [item('x', 'g', 'fail'), item('x', 'h', 'pass')], { perLabel }),
    ).toThrow('the id "x" is used twice');
    expect(() => selectBalanced({ ...selection, seed: 'a|b' }, candidates, { perLabel })).toThrow(
      'selection.seed must be letters, digits, "_", "." and "-", got "a|b"',
    );
    expect(() =>
      selectBalanced({ ...selection, dataset: 'Demo Set' }, candidates, { perLabel }),
    ).toThrow('selection.dataset must be lowercase words joined by "-", got "Demo Set"');
  });
});

describe('rows', () => {
  it('reads each nonblank line, and splits only at line ends', () => {
    const text = `{"a":"x\u2028y"}\r\n\n  \t\n{"a":2}\r{"a":3}`;
    expect(jsonLines(text, 'rows')).toEqual([{ a: 'x\u2028y' }, { a: 2 }, { a: 3 }]);
  });

  it('names the file and the line of a row that is no JSON', () => {
    expect(() => jsonLines('{"a":1}\n{oops}\n', 'response.jsonl')).toThrow(
      'response.jsonl: line 2 is no JSON',
    );
  });

  it('reads a field of the right type or names the field and the value', () => {
    const row = recordOf({ id: 'a', n: 2, list: [1], bad: Number.NaN }, 'row 1');
    expect(stringAt(row, 'id', 'row 1')).toBe('a');
    expect(numberAt(row, 'n', 'row 1')).toBe(2);
    expect(() => stringAt(row, 'n', 'row 1')).toThrow('row 1.n must be a string, got 2');
    expect(() => numberAt(row, 'bad', 'row 1')).toThrow('row 1.bad must be a finite number');
    expect(() => recordOf([1], 'row 2')).toThrow('row 2 must be an object');
  });
});

describe('text', () => {
  it('cuts a text to one line', () => {
    expect(clip('a  b\n c', 10)).toBe('a b c');
    expect(clip('abcdefghij', 5)).toBe('abcd…');
  });
});
