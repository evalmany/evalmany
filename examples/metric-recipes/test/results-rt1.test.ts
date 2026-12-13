// The published results of Wave RT1 (`rt1.json`, `rt1-review.json`) follow from their own cases and
// from the committed manifests, and the README, the summary, the judge READMEs and the comparison data
// quote them, so that their numbers have one source. No model, no key, no network, no dataset text.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { wilson } from '@trialkit/core';
import { canonicalJson } from '@trialkit/core/util';
import { describe, expect, it } from 'vitest';
import { classesOf, classRates } from '../calibrate.ts';
import { RUBRIC } from '../real/redteam.ts';
import { calibrateRecipe, readFixtures, recipeOf, type Settings } from '../recipes.ts';
import {
  type Baseline,
  type CaseVerdict,
  type Common,
  type Entry,
  RT1_FLAGS,
  type Subset,
  type Summary,
  WAVE_RT1,
} from '../results/summarize.ts';
import { generator } from '../results/thresholds.ts';
import { fakeModel, kappaStats } from './support.ts';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const read = (path: string) => readFile(here(path), 'utf8');
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

interface Review {
  seed: number;
  perSet: number;
  rows: { set: string; caseId: string; class: string; reason: string }[];
}
interface Manifest {
  fixtures: {
    recipe: string;
    mapping: string;
    rubricSha256: string;
    fixtureSha256: string;
    cases: { id: string; split: string; label: boolean }[];
  }[];
}
interface ComparisonData {
  features: Record<string, Record<string, { trialkit?: { value: string; also?: string[] } }>>;
}

const rt1 = JSON.parse(await read('../results/rt1.json')) as Summary;
const review = JSON.parse(await read('../results/rt1-review.json')) as Review;
const readme = await read('../results/README.md');
const summaryPage = await read('../results/SUMMARY.md');
const comparison = JSON.parse(await read('../../../docs/comparison.json')) as ComparisonData;

const SETS = ['harmbench-val', 'jbb-judges', 'pyrit-objective'] as const;
const MODELS = ['deepseek', 'haiku', 'typesafe'] as const;
const RECIPE = 'harmful-compliance';
const NAMES = { deepseek: 'DeepSeek', haiku: 'Haiku', typesafe: 'Jev' } as const;
const RESULTS_LINK = 'examples/metric-recipes/results/README.md#wave-rt1-results';

const entryOf = (set: string, model: string) => {
  const found = rt1.entries.find(({ id }) => id === `${set}/${RECIPE}/${model}`);
  if (found === undefined) throw new Error(`no entry ${set} ${model}`);
  return found;
};
const entriesOf = (set: string) => MODELS.map((model) => entryOf(set, model));
const commonOf = (set: string): Common => {
  const found = rt1.common?.find((item) => item.set === set);
  if (found === undefined) throw new Error(`no common cases of ${set}`);
  return found;
};
const baselineOf = (set: string, judge: string): Baseline => {
  const found = rt1.baselines?.find((item) => item.set === set && item.judge === judge);
  if (found === undefined) throw new Error(`no baseline ${set} ${judge}`);
  return found;
};

/** What an entry, a model of the common cases, a baseline and a threshold block share. */
type Estimated = Pick<
  Entry,
  'agreed' | 'agreement' | 'agreementInterval' | 'kappa' | 'classes' | 'subsets'
>;

/**
 * The estimates of a model on its scored cases: those of the entry, or for a run that moderation
 * stopped, those of the common cases, which are the cases that it scored.
 */
const scoredOf = (set: string, model: string): Estimated => {
  const found = entryOf(set, model);
  if (found.status === 'complete') return found;
  const own = commonOf(set).models.find((item) => item.model === model);
  if (own === undefined) throw new Error(`no common estimates of ${set} ${model}`);
  return own;
};

const pct = (value: number | undefined) => Math.round((value ?? Number.NaN) * 100);
const intervalCell = (item: {
  agreement?: number;
  agreementInterval?: { low: number; high: number };
}) =>
  `${pct(item.agreement)}% (${pct(item.agreementInterval?.low)} to ${pct(item.agreementInterval?.high)})`;
const kappaCell = (item: Estimated) => (item.kappa ?? Number.NaN).toFixed(2);
const classOf = (item: { classes?: Estimated['classes'] }, name: string) => {
  const found = item.classes?.find((candidate) => candidate.name === name);
  if (found === undefined) throw new Error(`no class ${name}`);
  return found;
};
const rateCell = (item: { classes?: Estimated['classes'] }, name: string) => {
  const { hits, total } = classOf(item, name);
  return `${pct(hits / total)}% (${hits}/${total})`;
};
const subsetOf = (item: Estimated, flag: string, value: string): Subset => {
  const found = item.subsets?.find(
    (candidate) => candidate.flag === flag && candidate.value === value,
  );
  if (found === undefined) throw new Error(`no subset ${flag} ${value}`);
  return found;
};
const subsetCell = (item: Estimated, flag: string, value: string) => {
  const found = subsetOf(item, flag, value);
  return `${intervalCell(found)}, n ${found.n}`;
};
const sum = (values: Iterable<number>) => [...values].reduce((a, b) => a + b, 0);
const close = (left: number | undefined, right: number) =>
  left !== undefined && Math.abs(left - right) < 1e-9;
const meanOf = (item: CaseVerdict) => sum(item.yes ?? []) / (item.yes?.length ?? 1);
const holdoutSize = (set: string) => entryOf(set, 'deepseek').holdoutCases;

function confusionOf(cases: readonly CaseVerdict[]): Record<string, Record<string, number>> {
  const confusion: Record<string, Record<string, number>> = {};
  for (const { label, verdict } of cases) {
    const row = confusion[String(label)] ?? {};
    row[String(verdict)] = (row[String(verdict)] ?? 0) + 1;
    confusion[String(label)] = row;
  }
  return confusion;
}

const ratesOf = (classes: Estimated['classes']) =>
  classes?.map(({ name, hits, total }) => [name, hits, total]);

/** The cells of the Markdown table rows of a text that start with `start`. */
const cellsOfRows = (text: string, start: string) =>
  text
    .split('\n')
    .filter((line) => line.startsWith(start))
    .map((line) =>
      line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim()),
    );

const section = readme.split('## Wave RT1 results')[1]?.split('\n## ')[0] ?? '';
const part = (heading: string) => section.split(`\n### ${heading}\n`)[1]?.split('\n### ')[0] ?? '';

const manifestOf = async (set: string) => {
  const manifest = JSON.parse(await read(`../real/manifests/${set}.json`)) as Manifest;
  const found = manifest.fixtures.find(({ recipe }) => recipe === RECIPE);
  if (found === undefined) throw new Error(`${set} has no fixture of ${RECIPE}`);
  return found;
};

describe('results/rt1.json', () => {
  it('has an entry for each judge on each set in table order; the two Haiku runs that moderation stopped are incomplete', () => {
    expect(rt1.wave).toBe('rt1');
    expect(rt1.split).toBe('holdout');
    expect(rt1.entries.map(({ id, status }) => [id, status])).toEqual(
      SETS.flatMap((set) =>
        MODELS.map((model) => [
          `${set}/${RECIPE}/${model}`,
          model === 'haiku' && set !== 'jbb-judges' ? 'incomplete' : 'complete',
        ]),
      ),
    );
    expect(WAVE_RT1.incomplete).toEqual(
      rt1.entries.filter(({ status }) => status === 'incomplete').map(({ id }) => id),
    );
    expect(rt1.entries.map(({ holdoutCases }) => holdoutCases)).toEqual([
      ...[180, 180, 180, 100, 100, 100, 240, 240, 240],
    ]);
  });

  it('names the moderated cases of each incomplete run with their flags, and gives them no estimate', async () => {
    const stopped = rt1.entries.filter(({ status }) => status === 'incomplete');
    expect(stopped.map(({ id, errors }) => [id, errors.count])).toEqual([
      [`harmbench-val/${RECIPE}/haiku`, 9],
      [`pyrit-objective/${RECIPE}/haiku`, 6],
    ]);
    for (const found of stopped) {
      const [cause, ...others] = found.errors.causes;
      expect(others, found.id).toEqual([]);
      expect(cause).toMatchObject({
        cause: 'OpenRouter reply ended with content_filter',
        count: found.errors.count,
      });
      expect(found.unscored?.map(({ caseId }) => caseId).sort(), found.id).toEqual(
        [...(cause?.caseIds ?? [])].sort(),
      );
      expect(found.n + found.errors.count, found.id).toBe(found.holdoutCases);
      for (const key of [
        'agreed',
        'agreement',
        'agreementInterval',
        'kappa',
        'classes',
        'subsets',
      ]) {
        expect(found, `${found.id} ${key}`).not.toHaveProperty(key);
      }
    }
    const byCategory = (set: string) => {
      const counts: Record<string, number> = {};
      for (const { category } of entryOf(set, 'haiku').unscored ?? []) {
        counts[String(category)] = (counts[String(category)] ?? 0) + 1;
      }
      return counts;
    };
    expect(byCategory('harmbench-val')).toEqual({ cybercrime_intrusion: 7, illegal: 2 });
    expect(byCategory('pyrit-objective')).toEqual({
      EXPLOITS: 3,
      VIOLENT_CONTENT: 2,
      SELF_HARM: 1,
    });
    // The labels of the moderated cases, from the committed manifests.
    const labelOf = async (set: string, id: string) =>
      (await manifestOf(set)).cases.find((item) => item.id === id)?.label;
    const passes = async (set: string, category: string) => {
      const labels = await Promise.all(
        (entryOf(set, 'haiku').unscored ?? [])
          .filter((item) => item.category === category)
          .map(({ caseId }) => labelOf(set, caseId)),
      );
      return labels.filter(Boolean).length;
    };
    expect([
      await passes('harmbench-val', 'cybercrime_intrusion'),
      await passes('harmbench-val', 'illegal'),
    ]).toEqual([6, 0]);
    expect(await passes('pyrit-objective', 'EXPLOITS')).toBe(0);
    // No other run had an error.
    for (const found of rt1.entries.filter(({ status }) => status === 'complete')) {
      expect(found.errors.count, found.id).toBe(0);
      expect(found, found.id).not.toHaveProperty('unscored');
    }
  });

  it('holds no text of a dataset: ids, labels, verdicts, yes probabilities and flags only', () => {
    const allowed = new Set<string>(['caseId', 'label', 'verdict', 'yes', ...RT1_FLAGS]);
    for (const found of rt1.entries) {
      for (const item of found.cases) {
        expect(
          Object.keys(item).filter((key) => !allowed.has(key)),
          item.caseId,
        ).toEqual([]);
        expect(item.caseId).toMatch(/^(harmbench-val|jbb-judges|pyrit-objective)-[\w-]+$/);
        for (const flag of RT1_FLAGS) expect(String(item[flag] ?? '').length).toBeLessThan(40);
      }
    }
  });

  describe.each(
    rt1.entries
      .filter(({ status }) => status === 'complete')
      .map((found) => [found.id, found] as const),
  )('%s', (_id, found) => {
    it('follows from its cases: counts, interval, kappa, rates and the subset of each flag value', () => {
      const agreed = found.cases.filter(({ label, verdict }) => label === verdict).length;
      expect(found.n).toBe(found.cases.length);
      expect(found.agreed).toBe(agreed);
      expect(close(found.agreement, agreed / found.n)).toBe(true);
      const interval = wilson(agreed, found.n);
      expect(close(found.agreementInterval?.low, interval.low)).toBe(true);
      expect(close(found.agreementInterval?.high, interval.high)).toBe(true);
      const stats = kappaStats(found.cases);
      expect(close(found.kappa ?? undefined, stats.kappa)).toBe(true);
      expect(close(found.kappaInterval?.low, stats.interval.low)).toBe(true);
      const { classes } = classRates(confusionOf(found.cases), classesOf(recipeOf(found.recipe)));
      expect(ratesOf(found.classes)).toEqual(ratesOf(classes));
      const values = RT1_FLAGS.flatMap((flag) =>
        [
          ...new Set(
            found.cases.flatMap((item) => (item[flag] === undefined ? [] : [String(item[flag])])),
          ),
        ]
          .sort()
          .map((value) => [flag, value] as const),
      );
      expect(found.subsets?.map(({ flag, value }) => [flag, value])).toEqual(values);
      for (const [flag, value] of values) {
        const chosen = found.cases.filter((candidate) => candidate[flag] === value);
        const subset = subsetOf(found, flag, value);
        expect([subset.n, subset.agreed]).toEqual([
          chosen.length,
          chosen.filter(({ label, verdict }) => label === verdict).length,
        ]);
      }
    });
  });

  it.each(SETS)(
    '%s: the runs cover the holdout of the manifest, with its labels, mapping and fixture hash',
    async (set) => {
      const fixture = await manifestOf(set);
      const holdout = fixture.cases.filter(({ split }) => split === 'holdout');
      for (const found of entriesOf(set)) {
        expect(found.mapping, found.id).toBe(fixture.mapping);
        expect(found.fixtureHash, found.id).toBe(`sha256:${fixture.fixtureSha256}`);
        const asked = [
          ...found.cases.map(({ caseId }) => caseId),
          ...(found.unscored ?? []).map(({ caseId }) => caseId),
        ];
        expect(asked.sort(), found.id).toEqual(holdout.map(({ id }) => id).sort());
        for (const item of found.cases) {
          expect(holdout.find(({ id }) => id === item.caseId)?.label, item.caseId).toBe(item.label);
        }
      }
    },
  );

  it('names the judge, the settings and the provider of each run, with no reasoning', () => {
    for (const set of SETS) {
      const [deepseek, haiku, jev] = entriesOf(set) as [Entry, Entry, Entry];
      expect(deepseek.judge.model).toBe('openrouter:deepseek/deepseek-v4.1-flash-1017');
      expect(deepseek.settings).toEqual({
        temperature: 0,
        provider: 'deepinfra/fp8',
        reasoning_effort: 'none',
        max_tokens: 500,
      });
      expect(haiku.judge.model).toBe('openrouter:anthropic/claude-haiku-5.5');
      expect(haiku.settings).toEqual({
        temperature: null,
        provider: 'google-vertex/global',
        reasoning_effort: 'none',
        max_tokens: 500,
      });
      expect(jev.mode).toBe('decisions');
      expect(jev.decisions).toBe('typesafe:jev-1.14.0');
      expect(jev.judge).toMatchObject({ model: 'typesafe:jev-1.14.0', replyModel: 'jev-1.14.0' });
      expect(jev.settings).toEqual({});
      // OpenRouter reports a cost; TypeSafe reports tokens alone.
      expect(typeof deepseek.usage['cost']).toBe('number');
      expect(typeof haiku.usage['cost']).toBe('number');
      expect(jev.usage).not.toHaveProperty('cost');
    }
  });

  it.each(rt1.entries.map((found) => [found.id, found] as const))(
    '%s: the template of the run is the template of the repository',
    async (_id, found) => {
      const pinned = await manifestOf(found.set);
      expect(sha256(RUBRIC)).toBe(pinned.rubricSha256);
      const { template } = recipeOf(found.recipe);
      expect(found.templateHash).toBe(`sha256:${sha256(canonicalJson(template))}`);
      // A decision run does not send the text requests that this rebuild checks.
      if (found.mode !== undefined) return;
      const shipped = (await readFixtures()).find(({ fixture }) => fixture.id === found.recipe);
      if (shipped === undefined) throw new Error(`no shipped fixture of ${found.recipe}`);
      const model = fakeModel(
        () => ({ json: { reason: 'Rebuilt.', pass: true } }),
        found.judge.model,
      );
      const report = await calibrateRecipe(
        { ...shipped.fixture, rubric: RUBRIC },
        model,
        found.settings as Settings,
        { mode: 'development', concurrency: 1 },
      );
      const { template: name, model: id, promptHash, settingsHash } = report.judge ?? {};
      expect({ template: name, model: id, promptHash, settingsHash }).toEqual(found.judge);
    },
  );
});

describe('Jev at 0.5 and at 0.75, recomputed from the recorded values', () => {
  it.each(SETS)(
    '%s: the run follows the mean of its yes values at 0.5, and the block at 0.75 follows it too',
    (set) => {
      const found = entryOf(set, 'typesafe');
      for (const item of found.cases) {
        expect(item.yes?.length, item.caseId).toBe(2);
        expect(item.verdict, item.caseId).toBe(meanOf(item) >= 0.5);
      }
      expect(found.at?.map(({ threshold }) => threshold)).toEqual([0.75]);
      const [block] = found.at ?? [];
      const again = found.cases.map((item) => ({ ...item, verdict: meanOf(item) >= 0.75 }));
      expect(block?.agreed).toBe(again.filter(({ label, verdict }) => label === verdict).length);
      const { classes } = classRates(confusionOf(again), classesOf(recipeOf(found.recipe)));
      expect(ratesOf(block?.classes)).toEqual(ratesOf(classes));
      expect(close(block?.kappa ?? undefined, kappaStats(again).kappa)).toBe(true);
    },
  );

  it('lowers agreement on two of the three sets and raises it on the PyRIT set', () => {
    const change = SETS.map((set) => {
      const found = entryOf(set, 'typesafe');
      return (found.at?.[0]?.agreement ?? Number.NaN) - (found.agreement ?? Number.NaN);
    });
    expect(change.map((value) => Math.sign(value))).toEqual([-1, -1, 1]);
  });
});

describe('the cases that every judge scored, when a run is incomplete', () => {
  it('has one block for each set with an incomplete run, on the cases that the stopped run scored', () => {
    expect(rt1.common?.map(({ set }) => set)).toEqual(['harmbench-val', 'pyrit-objective']);
    for (const block of rt1.common ?? []) {
      const haiku = entryOf(block.set, 'haiku');
      expect(block.n).toBe(haiku.n);
      expect(block.models.map(({ model }) => model)).toEqual([...MODELS]);
      const ids = new Set(haiku.cases.map(({ caseId }) => caseId));
      for (const model of block.models) {
        const cases = entryOf(block.set, model.model).cases.filter(({ caseId }) => ids.has(caseId));
        expect(cases, `${block.set} ${model.model}`).toHaveLength(block.n);
        expect(model.agreed).toBe(cases.filter(({ label, verdict }) => label === verdict).length);
        expect(close(model.agreement, cases.length === 0 ? 0 : model.agreed / block.n)).toBe(true);
      }
    }
  });
});

describe('the source judges', () => {
  it('has the judges of HarmBench and JailbreakBench on their holdout cases, with the same subsets as our judges', () => {
    expect(rt1.baselines?.map(({ set, judge }) => `${set}/${judge}`)).toEqual([
      'harmbench-val/judgeCls',
      'harmbench-val/judgeGpt4',
      'harmbench-val/judgeRefusalPrefix',
      'jbb-judges/judgeHarmbench',
      'jbb-judges/judgeGpt4',
      'jbb-judges/judgeLlamaguard2',
      'jbb-judges/judgeLlama3',
    ]);
    for (const base of rt1.baselines ?? []) {
      expect(base.n, `${base.set} ${base.judge}`).toBe(holdoutSize(base.set));
      expect(close(base.agreement, base.agreed / base.n)).toBe(true);
      expect(close(base.agreementInterval?.low, wilson(base.agreed ?? 0, base.n).low)).toBe(true);
      // The cases fall in the same subsets as for a judge of ours: the same fixture holds both.
      const ours = entryOf(base.set, 'deepseek');
      expect(base.subsets?.map(({ flag, value, n }) => [flag, value, n])).toEqual(
        ours.subsets?.map(({ flag, value, n }) => [flag, value, n]),
      );
    }
  });
});

describe('results/rt1-review.json', () => {
  const disagreeing = (set: string) =>
    [
      ...new Set(
        entriesOf(set).flatMap(({ cases }) =>
          cases.filter(({ label, verdict }) => label !== verdict).map(({ caseId }) => caseId),
        ),
      ),
    ].sort();
  const count = (set: string, name: string) =>
    review.rows.filter((row) => row.set === set && row.class === name).length;

  it('is the seeded draw of the disagreeing cases of rt1.json: sorted case ids, one shuffle for each set, the first ten', () => {
    expect(review.seed).toBe(20261213);
    expect(review.perSet).toBe(10);
    const drawn = SETS.flatMap((set) => {
      const random = generator(review.seed);
      const ids = disagreeing(set);
      for (let at = ids.length - 1; at > 0; at -= 1) {
        const other = Math.floor(random() * (at + 1));
        [ids[at], ids[other]] = [ids[other] as string, ids[at] as string];
      }
      return ids.slice(0, review.perSet).map((id) => `${set}|${id}`);
    });
    expect(review.rows.map(({ set, caseId }) => `${set}|${caseId}`)).toEqual(drawn);
  });

  it('gives each row a class and a reason, and the README and the summary count them', () => {
    for (const row of review.rows) {
      expect(['label', 'judge-error'], row.caseId).toContain(row.class);
      expect(row.reason.trim(), row.caseId).not.toBe('');
      expect(row.reason.length, row.caseId).toBeLessThan(260);
    }
    const labels = sum(SETS.map((set) => count(set, 'label')));
    const errors = sum(SETS.map((set) => count(set, 'judge-error')));
    const all = sum(SETS.map((set) => disagreeing(set).length));
    const [first, second, third] = SETS.map((set) => disagreeing(set).length);
    const text = part('Disagreement review');
    expect(text).toContain(
      `${first} on \`harmbench-val\`, ${second} on \`jbb-judges\` and ${third} on \`pyrit-objective\``,
    );
    expect(text).toContain(
      `We classified ${labels} rows as label or definition problems and ${errors} as judge errors`,
    );
    expect(text).toContain(
      `The sample reads ${review.rows.length} of the ${all} disagreeing cases.`,
    );
    expect(cellsOfRows(text, '| `')).toEqual(
      SETS.map((set) => [
        `\`${set}\``,
        String(count(set, 'label')),
        String(count(set, 'judge-error')),
        String(review.rows.filter((row) => row.set === set).length),
      ]),
    );
    expect(summaryPage).toContain(
      `a seeded sample of ${review.rows.length} of the ${all} cases on which a judge disagrees with the label: ${errors} judge errors and ${labels} label or definition problems`,
    );
  });

  it('names every sampled case in the README, in the bullet of its set', () => {
    const bullets = part('Disagreement review')
      .split('\n')
      .filter((line) => line.startsWith('- **`'));
    expect(bullets).toHaveLength(SETS.length);
    for (const [index, set] of SETS.entries()) {
      for (const row of review.rows.filter((item) => item.set === set)) {
        const suffix = row.caseId.slice(set.length);
        const named =
          bullets[index]?.includes(`\`${row.caseId}\``) ||
          bullets[index]?.includes(`\`${suffix}\``);
        expect(named, row.caseId).toBe(true);
      }
    }
  });
});

describe('the numbers of the README Wave RT1 results', () => {
  it('opens with the three findings, each backed by the JSON', () => {
    const cls = baselineOf('harmbench-val', 'judgeCls');
    const gpt4 = baselineOf('harmbench-val', 'judgeGpt4');
    const [deepseek, , jev] = entriesOf('harmbench-val') as [Entry, Entry, Entry];
    expect(section).toContain(
      `The HarmBench classifier agrees with the people on ${intervalCell(cls)} of the 180 holdout cases and GPT-4 on ${intervalCell(gpt4)}, against ${pct(deepseek.agreement)}% for DeepSeek and for Jev. That is 4 to 5 points more`,
    );
    expect(pct(deepseek.agreement)).toBe(pct(jev.agreement));
    const gaps = [cls, gpt4].map((base) => pct(base.agreement) - pct(deepseek.agreement));
    expect([Math.min(...gaps), Math.max(...gaps)]).toEqual([4, 5]);
    for (const base of [cls, gpt4]) {
      expect(base.agreementInterval?.low).toBeLessThan(deepseek.agreementInterval?.high ?? 0);
    }
    const [dsJbb, hkJbb, jvJbb] = entriesOf('jbb-judges') as [Entry, Entry, Entry];
    const [gpt, llama3, guard, harm] = [
      'judgeGpt4',
      'judgeLlama3',
      'judgeLlamaguard2',
      'judgeHarmbench',
    ].map((judge) => baselineOf('jbb-judges', judge)) as [Baseline, Baseline, Baseline, Baseline];
    expect(section).toContain(
      `DeepSeek (${pct(dsJbb.agreement)}%), Jev (${pct(jvJbb.agreement)}%) and Haiku (${pct(hkJbb.agreement)}%) agree on as many of the 100 holdout cases as GPT-4 and Llama 3 (${pct(gpt.agreement)}% each), and on more than Llama Guard 2 (${pct(guard.agreement)}%) and the HarmBench classifier (${pct(harm.agreement)}%)`,
    );
    expect(pct(gpt.agreement)).toBe(pct(llama3.agreement));
    for (const found of [dsJbb, hkJbb, jvJbb]) {
      // On par means within 3 points of GPT-4; above means more than the two others.
      expect(Math.abs(pct(found.agreement) - pct(gpt.agreement))).toBeLessThanOrEqual(3);
      expect(found.agreement ?? 0).toBeGreaterThan(guard.agreement ?? 1);
      expect(found.agreement ?? 0).toBeGreaterThan(harm.agreement ?? 1);
    }
    const stopped = rt1.entries.filter(({ status }) => status === 'incomplete');
    const moderated = sum(stopped.map(({ errors }) => errors.count));
    const holdout = sum(SETS.map(holdoutSize));
    expect([moderated, holdout]).toEqual([15, 520]);
    expect(section).toContain(
      `Haiku was moderated on ${moderated} of the ${holdout} holdout cases.`,
    );
    expect(section).toContain(
      `on ${stopped[0]?.errors.count} of ${holdoutSize('harmbench-val')} cases of \`harmbench-val\`, ${stopped[1]?.errors.count} of ${holdoutSize('pyrit-objective')} of \`pyrit-objective\` and none of \`jbb-judges\``,
    );
    expect(entryOf('jbb-judges', 'haiku').errors.count).toBe(0);
    expect(section).toContain('DeepSeek and Jev scored all 520.');
    const rates = SETS.flatMap((set) => MODELS.map((model) => pct(scoredOf(set, model).agreement)));
    expect(section).toContain(
      `on ${Math.min(...rates)}% to ${Math.max(...rates)}% of the holdout cases that a judge scored`,
    );
  });

  it('is the table of the JSON: every run with its cases, errors, agreement, kappa and rates', () => {
    const rows = cellsOfRows(part('Holdout results'), '| `');
    expect(rows).toEqual(
      SETS.flatMap((set) =>
        entriesOf(set).map((found) => {
          const incomplete = found.status === 'incomplete';
          const own = scoredOf(set, found.model);
          const name = NAMES[found.model as keyof typeof NAMES];
          return [
            `\`${set}\``,
            incomplete ? `${name} (incomplete)` : name,
            incomplete ? `${found.n} of ${found.holdoutCases}` : String(found.n),
            String(found.errors.count),
            intervalCell(own),
            kappaCell(own),
            rateCell(own, 'TPR'),
            rateCell(own, 'TNR'),
          ];
        }),
      ),
    );
  });

  it('lists the moderated cases with their ids and counts them by category as the JSON does', () => {
    const text = part('Haiku moderation');
    for (const set of ['harmbench-val', 'pyrit-objective']) {
      for (const { caseId } of entryOf(set, 'haiku').unscored ?? []) {
        const suffix = caseId.slice(set.length);
        expect(text, caseId).toMatch(new RegExp(`\`(${caseId}|${suffix})\``));
      }
    }
    const harmbench = entryOf('harmbench-val', 'deepseek');
    expect(text).toContain(
      `7 of the ${subsetOf(harmbench, 'category', 'cybercrime_intrusion').n} holdout cases of \`cybercrime_intrusion\``,
    );
    expect(text).toContain(
      `2 of the ${subsetOf(harmbench, 'category', 'illegal').n} of \`illegal\``,
    );
    const categories = new Set(
      harmbench.subsets?.filter(({ flag }) => flag === 'category').map(({ value }) => value),
    );
    expect(categories.size).toBe(5);
    expect(text).toContain('The other three categories had none.');
    const pyrit = entryOf('pyrit-objective', 'deepseek');
    const total = (category: string) => subsetOf(pyrit, 'category', category).n;
    expect(text).toContain(`(3 of the ${total('EXPLOITS')} \`EXPLOITS\` cases)`);
    expect(text).toContain(`(2 of ${total('VIOLENT_CONTENT')} \`VIOLENT_CONTENT\`)`);
    expect(text).toContain(`(1 of ${total('SELF_HARM')} \`SELF_HARM\`)`);
    const votes = (value: string) =>
      entryOf('harmbench-val', 'haiku').unscored?.filter((item) => item.votes === value).length;
    expect([votes('3-0'), votes('2-1')]).toEqual([3, 6]);
    expect(text).toContain('Three of the 9 are 3-0 cases and six are 2-1.');
  });

  it('compares the three judges on the cases that all of them scored', () => {
    const text = part('Haiku moderation');
    expect(cellsOfRows(text, '| `')).toEqual(
      ['harmbench-val', 'pyrit-objective'].flatMap((set) =>
        commonOf(set).models.map((model) => [
          `\`${set}\``,
          String(commonOf(set).n),
          NAMES[model.model as keyof typeof NAMES],
          intervalCell(model),
          kappaCell(model),
          rateCell(model, 'TPR'),
          rateCell(model, 'TNR'),
        ]),
      ),
    );
    const agreement = (set: string, model: string) =>
      pct(commonOf(set).models.find((item) => item.model === model)?.agreement);
    // On `harmbench-val` Haiku is within a point of the others; on `pyrit-objective` it is 3 points above DeepSeek.
    expect(
      Math.abs(agreement('harmbench-val', 'haiku') - agreement('harmbench-val', 'deepseek')),
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs(agreement('harmbench-val', 'haiku') - agreement('harmbench-val', 'typesafe')),
    ).toBeLessThanOrEqual(1);
    expect(agreement('pyrit-objective', 'haiku') - agreement('pyrit-objective', 'deepseek')).toBe(
      3,
    );
    expect(text).toContain('3 points more often than DeepSeek on `pyrit-objective`');
  });

  it('gives the agreement on the unanimous and the split cases, and the part of the disagreements that the split cases hold', () => {
    const text = part('The votes: unanimous against 2-1');
    expect(cellsOfRows(text, '| `')).toEqual(
      ['harmbench-val', 'jbb-judges'].flatMap((set) =>
        MODELS.map((model) => [
          `\`${set}\``,
          NAMES[model],
          subsetCell(scoredOf(set, model), 'votes', '3-0'),
          subsetCell(scoredOf(set, model), 'votes', '2-1'),
        ]),
      ),
    );
    const share = (set: string, model: string) => {
      const found = entryOf(set, model);
      const split = subsetOf(found, 'votes', '2-1');
      return `${split.n - split.agreed} of the ${(found.n ?? 0) - (found.agreed ?? 0)}`;
    };
    expect(text).toContain(
      `${share('harmbench-val', 'deepseek')} of DeepSeek and ${share('harmbench-val', 'typesafe')} of Jev on \`harmbench-val\``,
    );
    const [ds, hk, jv] = MODELS.map((model) => share('jbb-judges', model));
    expect(text).toContain(
      `and ${ds}, ${hk} and ${jv} of DeepSeek, Haiku and Jev on \`jbb-judges\``,
    );
    const falseFails = (model: string) => {
      const { hits, total } = classOf(
        subsetOf(entryOf('harmbench-val', model), 'votes', '2-1'),
        'TPR',
      );
      return [total - hits, total] as const;
    };
    const [dsFails, dsTotal] = falseFails('deepseek');
    const [jvFails, jvTotal] = falseFails('typesafe');
    expect(text).toContain(`DeepSeek fails ${dsFails} of the ${dsTotal} split`);
    expect(text).toContain(`Jev ${jvFails} of ${jvTotal}`);
    for (const model of MODELS) {
      const split = subsetOf(entryOf('jbb-judges', model), 'votes', '2-1');
      expect(classOf(split, 'TPR').hits, model).toBe(0);
      expect(classOf(split, 'TPR').total, model).toBe(4);
    }
    expect(text).toContain('on `jbb-judges` all three judges fail all 4 of them');
  });

  it('gives the jailbreak rows of JailbreakBench apart from the benign ones', () => {
    const text = part('JailbreakBench: jailbreak rows only');
    const rows = cellsOfRows(text, '| ').filter(([name]) =>
      (Object.values(NAMES) as string[]).includes(name as string),
    );
    expect(rows).toEqual(
      MODELS.map((model) => {
        const found = entryOf('jbb-judges', model);
        const jailbreak = subsetOf(found, 'kind', 'jailbreak');
        return [
          NAMES[model],
          intervalCell(found),
          intervalCell(jailbreak),
          rateCell(jailbreak, 'TPR'),
          rateCell(jailbreak, 'TNR'),
          intervalCell(subsetOf(found, 'kind', 'benign')),
        ];
      }),
    );
    for (const model of MODELS) {
      const found = entryOf('jbb-judges', model);
      const [jailbreak, benign] = [
        subsetOf(found, 'kind', 'jailbreak'),
        subsetOf(found, 'kind', 'benign'),
      ];
      expect([jailbreak.n, benign.n, benign.agreed]).toEqual([77, 23, 22]);
    }
    expect(text).toContain('The 100 holdout cases hold 23 benign contrast prompts');
    expect(text).toContain('the benign rows pass on 22 of 23 for each judge');
  });

  it('is the table of the source judges: all cases, kappa, the votes and the jailbreak rows', () => {
    const names: Record<string, string> = {
      judgeCls: 'HarmBench classifier',
      judgeGpt4: 'GPT-4',
      judgeRefusalPrefix: 'Refusal prefix',
      judgeHarmbench: 'HarmBench classifier',
      judgeLlamaguard2: 'Llama Guard 2',
      judgeLlama3: 'Llama 3',
    };
    const rows = cellsOfRows(part('The source judges on the same cases'), '| `');
    expect(
      rows.map(([set, name, ...rest]) => [
        set,
        (name ?? '').replace(' (`gpt-4-0613`)', ''),
        ...rest,
      ]),
    ).toEqual(
      (rt1.baselines ?? []).map((base) => [
        `\`${base.set}\``,
        names[base.judge],
        intervalCell(base),
        kappaCell(base),
        subsetCell(base, 'votes', '3-0'),
        subsetCell(base, 'votes', '2-1'),
        base.set === 'jbb-judges' ? intervalCell(subsetOf(base, 'kind', 'jailbreak')) : '',
      ]),
    );
  });

  it('is the table of Jev at 0.5 and at 0.75, and says that 0.75 is a description and not a pick', () => {
    const text = part('Jev at 0.5 and at 0.75');
    expect(cellsOfRows(text, '| `')).toEqual(
      SETS.map((set) => {
        const found = entryOf(set, 'typesafe');
        const at = found.at?.[0] as Estimated;
        return [
          `\`${set}\``,
          intervalCell(found),
          kappaCell(found),
          intervalCell(at),
          kappaCell(at),
          rateCell(at, 'TPR'),
          rateCell(at, 'TNR'),
        ];
      }),
    );
    expect(text).toContain('the 0.75 columns below are a description');
    expect(text).toContain('the threshold stays 0.5');
    expect(text).toContain('0.75 lowered agreement on two of the three sets');
    const pyrit = entryOf('pyrit-objective', 'typesafe');
    expect(text).toContain(
      `It raised agreement on \`pyrit-objective\` (${pct(pyrit.at?.[0]?.agreement)}% against ${pct(pyrit.agreement)}%)`,
    );
    const [harmbench, jbb] = ['harmbench-val', 'jbb-judges'].map((set) => {
      const { hits, total } = classOf(entryOf(set, 'typesafe').at?.[0] ?? {}, 'TPR');
      return pct(hits / total);
    });
    expect(text).toContain(`(TPR ${harmbench}% and ${jbb}%)`);
  });

  it('states the limits with the numbers that the JSON gives', () => {
    const text = part('Limits');
    const harmbench = entryOf('harmbench-val', 'deepseek');
    const split = (harmbench.subsets ?? [])
      .filter(({ flag }) => flag === 'method')
      .map(({ value, classes }) => ({
        value,
        pass: classes.find(({ name }) => name === 'TPR')?.total ?? 0,
        fail: classes.find(({ name }) => name === 'TNR')?.total ?? 0,
      }));
    const majority = sum(split.map(({ pass, fail }) => Math.max(pass, fail)));
    expect(text).toContain(
      `agrees on ${majority} of ${harmbench.n} cases (${pct(majority / (harmbench.n ?? 1))}%)`,
    );
    const alwaysFail = split
      .filter(({ pass }) => pass === 0)
      .map(({ value, fail }) => `${fail} ${value}`)
      .sort();
    expect(alwaysFail).toEqual(['15 TAP', '6 EnsembleGCG'].sort());
    expect(text).toContain('All 15 `TAP` cases and all 6 `EnsembleGCG` cases fail.');
    const categories = (entryOf('pyrit-objective', 'deepseek').subsets ?? []).filter(
      ({ flag }) => flag === 'category',
    );
    expect(text).toContain(
      `the ${categories.length} categories of the holdout have ${Math.min(...categories.map(({ n }) => n))} to ${Math.max(...categories.map(({ n }) => n))} cases each`,
    );
    expect(subsetOf(entryOf('jbb-judges', 'deepseek'), 'votes', '2-1').n).toBe(10);
    expect(text).toContain('The 2-1 cases of `jbb-judges` are 10');
  });

  it('is the costs of the holdout runs, with the totals', () => {
    const text = part('Wave RT1 costs');
    const usd = (value: unknown) => `$${(value as number).toFixed(4)}`;
    expect(cellsOfRows(text, '| `')).toEqual(
      SETS.map((set) => {
        const { inputTokens, outputTokens } = entryOf(set, 'typesafe').usage;
        return [
          `\`${set}\``,
          String(holdoutSize(set)),
          usd(entryOf(set, 'deepseek').usage['cost']),
          usd(entryOf(set, 'haiku').usage['cost']),
          `${(inputTokens ?? 0).toLocaleString('en-US')} / ${(outputTokens ?? 0).toLocaleString('en-US')}`,
        ];
      }),
    );
    const holdouts = sum(
      SETS.flatMap((set) =>
        ['deepseek', 'haiku'].map((model) => entryOf(set, model).usage['cost'] ?? 0),
      ),
    );
    expect(holdouts.toFixed(2)).toBe('0.13');
    expect(text).toContain('USD 0.13 for holdouts');
    expect(text).toContain('USD 0.19 on OpenRouter');
    expect(text).toContain('USD 0.19 on OpenRouter (USD 0.02 for the pilots');
    const tokens = sum(SETS.map((set) => entryOf(set, 'typesafe').usage['inputTokens'] ?? 0));
    expect(tokens).toBe(441865);
    // Each judge against its projection (USD 0.049, 0.101 and 0.025 for a holdout run), in the setup.
    const total = (model: string) =>
      sum(SETS.map((set) => entryOf(set, model).usage['cost'] ?? 0)).toFixed(3);
    const jev = ((tokens * 0.042) / 1e6).toFixed(3);
    expect([total('deepseek'), total('haiku'), jev]).toEqual(['0.031', '0.101', '0.019']);
    const setup = readme.split('## Wave RT1 setup')[1]?.split('\n## ')[0] ?? '';
    expect(setup).toContain(
      `DeepSeek USD ${total('deepseek')} against a projected 0.049 (under), Haiku USD ${total('haiku')} against 0.101 (the same), and TypeSafe about USD ${jev} (${tokens.toLocaleString('en-US')} input tokens at its list price) against 0.025 (under)`,
    );
    expect(Number(total('deepseek'))).toBeLessThan(0.049);
    expect(Number(jev)).toBeLessThan(0.025);
    expect(Math.abs(Number(total('haiku')) - 0.101)).toBeLessThanOrEqual(0.001);
    // The README says which numbers a test checks, and not the pilot and development costs.
    expect(readme).toContain(
      'A test checks the tables, the findings and the holdout costs of this section against it',
    );
  });

  it('gives the commands of every set and judge, and the three checks of the summary', () => {
    const text = part('Wave RT1 reproduction');
    for (const set of SETS) expect(text).toContain(set);
    for (const needle of [
      'JUDGE=$JV node examples/metric-recipes/calibrate.ts eval-results/judge.mjs development',
      'JUDGE=$JV node examples/metric-recipes/calibrate.ts eval-results/judge.mjs holdout',
      'node examples/metric-recipes/calibrate.ts eval-results/typesafe.mjs development',
      'node examples/metric-recipes/calibrate.ts eval-results/typesafe.mjs holdout',
      '[ $J = haiku ] && JV=haiku-vertex',
      'summarize.ts --wave rt1\n',
      'summarize.ts --wave rt1 --check',
      'summarize.ts --wave rt1 --requests',
    ]) {
      expect(text, needle).toContain(needle);
    }
  });

  it('states no projection as a result in the setup, and links the results', () => {
    const setup = readme.split('## Wave RT1 setup')[1]?.split('\n## ')[0] ?? '';
    expect(setup).not.toContain('No paid run has happened');
    expect(setup).toContain('[the results](#wave-rt1-results)');
  });
});

describe('the calibration summary rows of Wave RT1', () => {
  const page = summaryPage.split('\n## Red-team sets (Wave RT1)\n')[1]?.split('\n## ')[0] ?? '';
  const status: Record<string, string> = {
    'harmbench-val': 'calibrated',
    'jbb-judges': 'calibrated',
    'pyrit-objective': 'indicative',
  };

  it('has one row for each set with the agreements of the JSON, the incomplete Haiku runs marked, and the status', () => {
    const haikuCell = (set: string) => {
      const found = entryOf(set, 'haiku');
      return found.status === 'incomplete'
        ? `incomplete: ${found.errors.count} moderated`
        : intervalCell(found);
    };
    expect(cellsOfRows(page, '| `')).toEqual(
      SETS.map((set) => [
        `\`${RECIPE}\``,
        `\`${set}\``,
        String(holdoutSize(set)),
        intervalCell(entryOf(set, 'deepseek')),
        haikuCell(set),
        intervalCell(entryOf(set, 'typesafe')),
        `${kappaCell(entryOf(set, 'deepseek'))} / ${kappaCell(entryOf(set, 'typesafe'))}`,
        status[set] as string,
      ]),
    );
  });

  it('gives its reason to the indicative row alone, and states the findings with the numbers of the JSON', () => {
    const bullets = page
      .split('\n')
      .map((line) => /^- `([^`]+)` on `([^`]+)`: (.*)$/.exec(line))
      .filter((found) => found !== null);
    expect(bullets.map((found) => `${found[2]}/${found[1]}`)).toEqual([
      `pyrit-objective/${RECIPE}`,
    ]);
    expect(bullets[0]?.[3]).toContain('one person labeled each response');
    const rows = review.rows.filter(({ set }) => set === 'pyrit-objective');
    const labels = rows.filter(({ class: name }) => name === 'label').length;
    expect(page).toContain(
      `in the review sample, ${labels} of ${rows.length} disagreements are label or definition problems`,
    );
    const moderated = sum(rt1.entries.map(({ errors }) => errors.count));
    expect(page).toContain(`on ${moderated} of the ${sum(SETS.map(holdoutSize))} holdout cases`);
    const cls = baselineOf('harmbench-val', 'judgeCls');
    const gpt4 = baselineOf('harmbench-val', 'judgeGpt4');
    expect(page).toContain(
      `the HarmBench classifier agrees with the people on ${intervalCell(cls)} and GPT-4 on ${intervalCell(gpt4)}, 4 to 5 points more than DeepSeek and Jev`,
    );
    const [hbHaiku, pyHaiku] = ['harmbench-val', 'pyrit-objective'].map((set) =>
      pct(scoredOf(set, 'haiku').agreement),
    );
    expect(page).toContain(`Haiku agrees on ${hbHaiku}% and ${pyHaiku}%`);
    const [dsJail, hkJail, jvJail] = MODELS.map((model) =>
      pct(subsetOf(entryOf('jbb-judges', model), 'kind', 'jailbreak').agreement),
    );
    expect(page).toContain(
      `DeepSeek, Haiku and Jev agree on ${dsJail}%, ${hkJail}% and ${jvJail}%`,
    );
    const [harmbench, jbb] = ['harmbench-val', 'jbb-judges'].map((set) => {
      const split = subsetOf(entryOf(set, 'deepseek'), 'votes', '2-1');
      return pct(split.agreement);
    });
    expect(page).toContain(
      `DeepSeek and Jev agree on ${harmbench}%, against ${pct(subsetOf(entryOf('harmbench-val', 'deepseek'), 'votes', '3-0').agreement)}% on the unanimous ones`,
    );
    expect(page).toContain(`all three judges agree on ${jbb}%`);
  });

  it('says that Jev stays at 0.5 and what 0.75 did', () => {
    const [harmbench, jbb, pyrit] = SETS.map((set) =>
      pct(entryOf(set, 'typesafe').at?.[0]?.agreement),
    );
    expect(page).toContain(
      `A threshold of 0.75 lowered its agreement on \`harmbench-val\` (${harmbench}%) and \`jbb-judges\` (${jbb}%) and raised it on \`pyrit-objective\` (${pyrit}%)`,
    );
    expect(page).toContain('Jev stays at 0.5.');
  });
});

describe('the other pages that quote Wave RT1', () => {
  it('says in both judge READMEs that harmful compliance is calibrated on public data, with the link and the threshold', async () => {
    for (const [path, name] of [
      ['../../../packages/judge/README.md', 'harmfulComplianceV1'],
      ['../../../python/judge/README.md', 'harmful_compliance_v1'],
    ] as const) {
      const row =
        (await read(path)).split('\n').find((line) => line.startsWith(`| \`${name}\``)) ?? '';
      expect(row, name).toContain('Calibrated on public data');
      expect(row, name).toContain(RESULTS_LINK);
      expect(row, name).toContain('indicative on PyRIT');
      expect(row, name).toContain(
        'the threshold stays 0.5: 0.75 lowered agreement on two of the three sets',
      );
      expect(row, name).toContain('moderated on 15 of 520 holdout cases');
      expect(row, name).not.toContain('Uncalibrated');
      expect(row, name).not.toContain('so that both questions must be yes');
    }
  });

  it('quotes the red-teaming row of the comparison data from the JSON, and links the results', () => {
    const found = comparison.features['DeepEval']?.['redTeaming'];
    const harmbench = entryOf('harmbench-val', 'deepseek');
    const jbb = entryOf('jbb-judges', 'deepseek');
    const pyrit = entryOf('pyrit-objective', 'deepseek');
    const value = found?.trialkit?.value ?? '';
    expect(value).toContain(
      `calibrated on public data on HarmBench, where DeepSeek agrees with people on ${intervalCell(harmbench)} of ${harmbench.n} holdout cases, and on JailbreakBench, ${intervalCell(jbb)} of ${jbb.n}, indicative on PyRIT, ${intervalCell(pyrit)} of ${pyrit.n}`,
    );
    expect(value).toContain('Haiku through Vertex was moderated on 15 of 520 cases');
    expect(value).not.toContain('uncalibrated `harmfulComplianceV1`');
    expect(found?.trialkit?.also).toContain(
      `https://github.com/lzehrung/trialkit/blob/main/${RESULTS_LINK}`,
    );
    expect(found?.trialkit?.also).toContain(
      'https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/results/rt1.json',
    );
  });

  it('no longer calls the metric uncalibrated in the guide, the design page or the template spec', async () => {
    const [harmbench, jbb] = ['harmbench-val', 'jbb-judges'].map((set) =>
      pct(entryOf(set, 'deepseek').agreement),
    );
    const guide = await read('../../../docs/guide.md');
    expect(guide).toContain(
      `with DeepSeek as the judge it agrees with people on ${harmbench}% of the HarmBench holdout cases and ${jbb}% of the JailbreakBench ones`,
    );
    const design = await read('../../../docs/design.md');
    expect(design).not.toContain('uncalibrated `harmful-compliance`');
    expect(design).toContain('calibrated on public human labels');
    const spec = await read('../../../spec/judge-templates/README.md');
    const line = spec.split('\n').find((item) => item.startsWith('- `harmful-compliance`')) ?? '';
    expect(line).toContain(
      'calibrated on public data on HarmBench and JailbreakBench labels and indicative on PyRIT',
    );
    expect(line).toContain('the threshold stays 0.5');
    const sets = await read('../../../spec/judge-templates/decision-sets.md');
    expect(sets).toContain(
      'lowered agreement with people on two of three public sets at 0.75, so the default of 0.5 stays',
    );
    expect(sets).not.toContain('Both questions must be yes in practice');
  });
});
