// The reruns of Wave 4: EVOUNA and Answer Equivalence on fresh groups, and HAGRID and HUMOD with a
// larger development split, with rows made for the test, and the committed manifests that tie each
// rerun to the set that it reruns.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  type AnswerEquivalenceParsed,
  type AnswerEquivalenceRow,
  answerEquivalenceFixture,
} from '../../real/answer-equivalence.ts';
import {
  ANSWER_EQUIVALENCE_W4_MAPPING,
  ANSWER_EQUIVALENCE_W4_PER_LABEL,
  answerEquivalenceW4Converter,
} from '../../real/answer-equivalence-w4.ts';
import {
  EVOUNA_MODELS,
  type EvounaParsed,
  type EvounaRow,
  evounaFixture,
  evounaGroup,
} from '../../real/evouna.ts';
import { EVOUNA_W4_MAPPING, EVOUNA_W4_PER_LABEL, evounaW4Converter } from '../../real/evouna-w4.ts';
import { readEarlier } from '../../real/shared/earlier.ts';
import { buildFixture } from '../../real/shared/fixture.ts';

const RUBRIC = 'Grade the answer.';
const manifestFile = (name: string) =>
  fileURLToPath(new URL(`../../real/manifests/${name}.json`, import.meta.url));

interface Manifest {
  fixtures: {
    recipe: string;
    mapping: string;
    rules: {
      earlier?: { manifest: string; groupsLeftOut: number };
      eligible: unknown;
    } & Record<string, unknown>;
    cases: { id: string; split: string; group: string; label: boolean }[];
  }[];
}
const manifest = async (name: string) =>
  JSON.parse(await readFile(manifestFile(name), 'utf8')) as Manifest;

const countBy = (cases: readonly { split: string; label: unknown }[]) => {
  const tally: Record<string, number> = {};
  for (const { split, label } of cases) {
    tally[`${split} ${label}`] = (tally[`${split} ${label}`] ?? 0) + 1;
  }
  return tally;
};

/** The sum of every number in a nested count. */
const total = (counts: unknown): number => {
  if (typeof counts === 'number') return counts;
  if (typeof counts !== 'object' || counts === null) return 0;
  return Object.values(counts).reduce<number>((sum, part) => sum + total(part), 0);
};

/** The sum of the `rules.eligible` counts of a fixture spec. */
const eligibleOf = (rules: unknown): number => {
  if (typeof rules !== 'object' || rules === null || !('eligible' in rules)) {
    throw new TypeError('the rules have no eligible counts');
  }
  return total(rules.eligible);
};

describe('a rerun on fresh data', () => {
  const evounaPool = (): EvounaParsed => ({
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

  it('leaves out the groups of the earlier manifest, counts what stays eligible, and says so in the rules', async () => {
    const parsed = evounaPool();
    const groups = new Set(
      Array.from({ length: 50 }, (_, group) => evounaGroup(`Question ${group}?`)),
    );
    const rerun = {
      mapping: EVOUNA_W4_MAPPING,
      perLabel: EVOUNA_W4_PER_LABEL,
      earlier: { manifest: 'evouna', groups },
    };
    const spec = evounaFixture(parsed, RUBRIC, rerun);
    expect(spec.mapping).toBe(EVOUNA_W4_MAPPING);
    expect(spec.rules).toMatchObject({ earlier: { manifest: 'evouna', groupsLeftOut: 50 } });
    expect(spec.cases).toHaveLength(300);
    const used = (cases: typeof spec.cases) =>
      cases.filter((item) => groups.has(String(item.evalCase.metadata?.['group'])));
    expect(used(spec.cases)).toEqual([]);
    // Without the rule, the same pool does give cases of those groups: the check can fail.
    const plain = evounaFixture(parsed, RUBRIC, { ...rerun, earlier: undefined });
    expect(used(plain.cases).length).toBeGreaterThan(0);
    // The eligible items are those that the rerun could take: 100 groups of 20 items, not 150.
    expect([eligibleOf(spec.rules), eligibleOf(plain.rules)]).toEqual([2000, 3000]);
    const built = await buildFixture(evounaW4Converter, spec);
    expect(
      built.fixture.cases.every(
        (item) => item.evalCase.metadata?.['mapping'] === EVOUNA_W4_MAPPING,
      ),
    ).toBe(true);
  });

  it('does the same for the question ids of Answer Equivalence, and keeps the failure reasons in equal parts', async () => {
    const parsed: AnswerEquivalenceParsed = {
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
    };
    const groups = new Set(parsed.rows.filter((_, index) => index % 5 === 0).map(({ qid }) => qid));
    const spec = answerEquivalenceFixture(parsed, RUBRIC, {
      mapping: ANSWER_EQUIVALENCE_W4_MAPPING,
      perLabel: ANSWER_EQUIVALENCE_W4_PER_LABEL,
      earlier: { manifest: 'answer-equivalence', groups },
    });
    expect(spec.cases).toHaveLength(300);
    expect(
      spec.cases.filter((item) => groups.has(String(item.evalCase.metadata?.['group']))),
    ).toEqual([]);
    expect(eligibleOf(spec.rules)).toBe(parsed.rows.length - groups.size);
    const kinds = (split: string) =>
      ['equivalent', 'different', 'removes'].map(
        (kind) =>
          spec.cases.filter(
            (item) => item.split === split && item.evalCase.metadata?.['kind'] === kind,
          ).length,
      );
    expect([kinds('development'), kinds('holdout')]).toEqual([
      [50, 25, 25],
      [100, 50, 50],
    ]);
    await buildFixture(answerEquivalenceW4Converter, spec);
  });

  it('reads the groups of one recipe in a committed manifest, and refuses another recipe', async () => {
    const found = await manifest('evouna');
    const earlier = await readEarlier('evouna', 'answer-correctness');
    expect(earlier.manifest).toBe('evouna');
    expect([...earlier.groups].sort()).toEqual(
      [...new Set(found.fixtures[0]?.cases.map(({ group }) => group))].sort(),
    );
    expect(earlier.groups.size).toBeGreaterThan(50);
    await expect(readEarlier('evouna', 'faithfulness')).rejects.toThrow(
      'the manifest evouna has no fixture of the recipe faithfulness',
    );
  });

  it.each([
    ['evouna-w4', 'evouna'],
    ['answer-equivalence-w4', 'answer-equivalence'],
  ])(
    '%s: the committed manifest shares no group with %s and counts what stayed eligible',
    async (name, earlier) => {
      const fresh = (await manifest(name)).fixtures[0];
      const first = (await manifest(earlier)).fixtures[0];
      expect(fresh?.rules.earlier?.manifest).toBe(earlier);
      const old = new Set(first?.cases.map(({ group }) => group));
      expect(fresh?.rules.earlier?.groupsLeftOut).toBe(old.size);
      expect(fresh?.cases.filter(({ group }) => old.has(group))).toEqual([]);
      expect(total(fresh?.rules.eligible)).toBeLessThan(total(first?.rules.eligible));
      expect(countBy(fresh?.cases ?? [])).toEqual({
        'development true': 50,
        'development false': 50,
        'holdout true': 100,
        'holdout false': 100,
      });
    },
  );

  it('keeps the holdout of HAGRID and gives HUMOD and HAGRID a development split of 100, with no rule of exclusion', async () => {
    const hagrid = (await manifest('hagrid')).fixtures[0];
    const wave4 = (await manifest('hagrid-w4')).fixtures[0];
    const holdout = (cases?: Manifest['fixtures'][number]['cases']) =>
      cases?.filter(({ split }) => split === 'holdout').map(({ id }) => id);
    expect(holdout(wave4?.cases)).toEqual(holdout(hagrid?.cases));
    expect(countBy(wave4?.cases ?? [])).toEqual({
      'development true': 50,
      'development false': 50,
      'holdout true': 75,
      'holdout false': 75,
    });
    const humod = (await manifest('humod-w4')).fixtures[0];
    expect(countBy(humod?.cases ?? [])).toEqual({
      'development true': 50,
      'development false': 50,
      'holdout true': 75,
      'holdout false': 75,
    });
    expect([wave4?.rules.earlier, humod?.rules.earlier]).toEqual([undefined, undefined]);
  });
});
