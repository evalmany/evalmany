import { expect, it } from 'vitest';
import { type Judged, judgePairs, type Pair, vcc2020Case } from '../../real/vcc2020.ts';
import discarded from '../../real/vcc2020-discarded-development.json' with { type: 'json' };
import {
  checkSplitRecordings,
  originalRecordings,
  selectUnanimous,
  unanimousCandidates,
} from '../../real/vcc2020-unanimous.ts';

function pair(
  suffix: number,
  scores: readonly number[],
  task = 'intra',
  target = 'TEF2',
  source = 'SEF1',
  reference = `ref-${target}_E30025.wav`,
): Pair {
  return { converted: `team01_${task}-${target}_${source}_E${suffix}.wav`, reference, scores };
}
const clips = ({ pair: recording }: Judged) => ({
  converted: { path: 'T01.zip', sha256: recording.converted },
  reference: { path: 'TAR.zip', sha256: recording.reference },
});
const original = { names: new Set<string>(), hashes: new Set<string>() };
const candidatesOf = (pairs: readonly Pair[], used = original) =>
  unanimousCandidates(judgePairs(pairs).judged, used, (item) => Promise.resolve(clips(item)));

it.each([
  ['a short vote', pair(1, [4, 4, 4]), original],
  ['a split vote', pair(1, [2, 3, 4, 4]), original],
  [
    'a previously used converted name',
    pair(1, [4, 4, 4, 4]),
    { ...original, names: new Set([pair(1, []).converted]) },
  ],
  [
    'a previously used reference name',
    pair(1, [4, 4, 4, 4]),
    { ...original, names: new Set([pair(1, []).reference]) },
  ],
  [
    'a copy of a previously used converted clip',
    pair(1, [4, 4, 4, 4]),
    { ...original, hashes: new Set([pair(1, []).converted]) },
  ],
  [
    'a copy of a previously used reference clip',
    pair(1, [4, 4, 4, 4]),
    { ...original, hashes: new Set([pair(1, []).reference]) },
  ],
] as const)(
  'excludes %s without excluding a fresh unanimous pair',
  async (_reason, excluded, used) => {
    const accepted = pair(2, [3, 4, 3, 4], 'cross', 'TMF1');
    const candidates = await candidatesOf([excluded, accepted], used);
    expect(candidates.map(({ item }) => item.pair)).toEqual([accepted]);
  },
);

it('refuses an original manifest missing a recording digest', () => {
  const row = {
    id: 'vcc2020-team01_intra-TEF2_SEF1_E1',
    group: 'ref-TEF2_E30025',
    split: 'development',
    fields: { 'output.clips.converted.sha256': 'a'.repeat(64) },
  };
  expect(() =>
    originalRecordings({
      name: 'vcc2020',
      fixtures: [{ recipe: 'voice-consistency', cases: [row] }],
    }),
  ).toThrow(/original VCC manifest.*output\.clips\.reference\.sha256/);
});

it('reports the second case and clip when recording bytes cross splits', () => {
  const { judged } = judgePairs([pair(1, [4, 4, 4, 4]), pair(2, [4, 4, 4, 4])]);
  const [dev, hold] = judged;
  if (dev === undefined || hold === undefined) throw new Error('expected two judged pairs');
  const cases = [
    vcc2020Case(dev, 'development', clips(dev)),
    vcc2020Case(hold, 'holdout', clips(hold)),
  ];
  expect(() => checkSplitRecordings(cases)).toThrow(
    /vcc2020-team01_intra-TEF2_SEF1_E2 reference \(TAR\.zip\) was also used in development/,
  );
});

it('caps an overrepresented reference independently in each language and label', async () => {
  const rows = ['intra', 'cross'].flatMap((task) =>
    [1, 4].flatMap((score, label) => {
      const votes = Array<number>(4).fill(score);
      const offset = 20 * label;
      return [
        ...Array.from({ length: 12 }, (_, i) => pair(offset + i, votes, task)),
        // This pair ranks below the saturated reference's quota under the fixed seed.
        pair(
          offset + (task === 'cross' && label === 1 ? 16 : 15),
          votes,
          task,
          'TEF2',
          'SEF1',
          'ref-TEF2_E30024.wav',
        ),
        pair(offset + 14, votes, task, 'TEM2', 'SEF2'),
      ];
    }),
  );
  const picked = selectUnanimous(await candidatesOf(rows), { development: 22, holdout: 2 });
  for (const task of ['intra', 'cross']) {
    for (const same of [true, false]) {
      const selected = picked.development.filter(
        ({ value: { item } }) => item.task === task && item.same === same,
      );
      expect(selected).toHaveLength(11);
      expect(selected.filter(({ group }) => group === 'ref-TEF2_E30025')).toHaveLength(10);
    }
  }
});

it('excludes a renamed copy of a discarded development conversion from holdout', async () => {
  const rows = ['intra', 'cross'].flatMap((task) =>
    [2, 4].flatMap((score) => [
      pair(score, Array<number>(4).fill(score), task),
      pair(score, Array<number>(4).fill(score), task, 'TEM2', 'SEF2'),
    ]),
  );
  const spent = discarded[0];
  if (spent === undefined) throw new Error('expected a discarded development case');
  const { judged } = judgePairs(rows);
  const candidates = await unanimousCandidates(judged, original, (item) => {
    const recording = clips(item);
    if (item.target === 'TEM2' && item.task === 'intra' && item.same) {
      recording.converted.sha256 = spent.sha256;
    }
    return Promise.resolve(recording);
  });
  expect(() => selectUnanimous(candidates, { development: 2, holdout: 2 })).toThrow(/holdout/);
});
