// Only the two control holdouts count as public evidence. The other arm and development
// cases let a reader check the decision without the prompts' replies or any dataset text.
import { readFileSync } from 'node:fs';
import { wilson } from '@evalmany/core';
import { canonicalJson } from '@evalmany/core/util';
import { expect, it } from 'vitest';
import { classesOf, classRates } from '../calibrate.ts';
import { sha256 } from '../real/shared/hash.ts';
import { recipeOf } from '../recipes.ts';
import { textEvidence } from '../results/status.ts';
import { type Entry, MODELS } from '../results/summarize.ts';
import { pairedBalancedAccuracy, RESAMPLES, SEED } from '../results/thresholds.ts';
import { kappaStats } from './support.ts';

const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');
const recipe = recipeOf('citation-grounding');
const page = read('../results/README.md');
const section = page.split('## Citation grounding: prompt comparison')[1]?.split('\n## ')[0] ?? '';
const rows = section
  .split('\n')
  .filter((line) => line.startsWith('| '))
  .map((line) =>
    line
      .split('|')
      .slice(1, -1)
      .map((value) => value.trim()),
  );
interface Source {
  id: string;
  group: string;
  label: boolean;
  split: string;
  fields: Record<string, string>;
}
function fixture(set: string, id = recipe.id) {
  const data = JSON.parse(read(`../real/manifests/${set}.json`)) as {
    fixtures: {
      recipe: string;
      fixtureSha256: string;
      mapping: string;
      cases: Source[];
      rules: {
        groups: number;
        limits: { shortcutExclusive: number };
        shortcuts: Record<string, Record<string, { auc: number; bestCut: number }>>;
      };
    }[];
  };
  const found = data.fixtures.find((x) => x.recipe === id);
  if (!found) throw Error(`Missing ${set}/${id}`);
  return found;
}
const alce = fixture('alce');
type Pair = {
  caseIdHash: string;
  group: string;
  human: boolean;
  control: boolean;
  challenger: boolean;
};
type Arm = Omit<Entry, 'cases' | 'holdoutCases'>;
type Run = Arm & {
  challenger: Arm;
  cases: Pair[];
  change?: ReturnType<typeof pairedBalancedAccuracy>;
};
const data = JSON.parse(read('../results/wave-citation.json')) as {
  date: string;
  entries: Run[];
  development: Run[];
  pilot: { n: number; passes: number; usage: { cost: number } }[];
  review: {
    alce: { caseIdHash: string; agent: boolean | null }[];
    alignment: { caseIdHash: string; classification: string }[];
  };
};
const percent = (x: number) => (100 * x).toFixed(1);
const delta = (x: number) => `${x > 0 ? '+' : ''}${percent(x)}`;
const runs = [...data.development, ...data.entries];
const hash = (value: unknown) => `sha256:${sha256(canonicalJson(value))}`;

it('used the unchanged built-in and exactly the published addition on the same cases', () => {
  const { template } = recipe;
  const control = 'sha256:3f5ecebd5587280f19b1ccd0bc46b43d0ba5dcaea15258ecb8fa7f93589f1a58';
  expect(hash(template)).toBe(control);
  const paragraph = section.split('\n').filter((line) => line.startsWith('> '));
  expect(paragraph).toHaveLength(1);
  const system = template.system.replace(
    '\n\nEvidence:',
    ` ${paragraph[0]?.slice(2)}\n\nEvidence:`,
  );
  const challenger = hash({ ...template, system });
  expect(challenger).not.toBe(control);
  expect(runs.map((run) => [run.set, run.model])).toEqual(
    ['alce', 'hagrid-w4', 'alce'].flatMap((set) => MODELS.map((model) => [set, model])),
  );
  for (const run of runs) {
    const source = fixture(run.set);
    const split = data.entries.includes(run) ? 'holdout' : 'development';
    const selected = source.cases.filter((x) => x.split === split);
    expect(run.cases).toEqual(
      selected.map((x) => ({
        caseIdHash: sha256(x.id),
        group: x.group,
        human: x.label,
        control: expect.any(Boolean),
        challenger: expect.any(Boolean),
      })),
    );
    expect(run.templateHash).toBe(control);
    expect(run.challenger.templateHash).toBe(challenger);
    expect(run.challenger.settings).toEqual(run.settings);
    expect(run.challenger.replyModels).toEqual(run.replyModels);
    expect(run.challenger.requestsHash).not.toBe(run.requestsHash);
    for (const side of ['control', 'challenger'] as const) {
      const arm = side === 'control' ? run : run.challenger;
      expect(arm).toMatchObject({
        recipe: recipe.id,
        set: run.set,
        model: run.model,
        status: 'complete',
        mapping: source.mapping,
        fixtureHash: `sha256:${source.fixtureSha256}`,
        n: selected.length,
        errors: { count: 0 },
      });
      if (split === 'holdout') {
        const dev = data.development.find((x) => x.set === run.set && x.model === run.model);
        expect(arm.requestsHash).toBe((side === 'control' ? dev : dev?.challenger)?.requestsHash);
      }
    }
  }
  const evidence = textEvidence().get('alce/citation-grounding');
  expect(evidence?.status).toBe('indicative');
  expect(evidence?.reason).toContain('noisy');
  expect(evidence?.runs).toEqual(data.entries);
});

function cell(run: Run, side: 'control' | 'challenger') {
  const arm = side === 'control' ? run : run.challenger;
  const pairs = run.cases.map((x) => ({ label: x.human, verdict: x[side] }));
  const confusion: Record<string, Record<string, number>> = {};
  for (const { label, verdict } of pairs) {
    const row = confusion[String(label)] ?? {};
    row[String(verdict)] = (row[String(verdict)] ?? 0) + 1;
    confusion[String(label)] = row;
  }
  const { classes, balanced } = classRates(confusion, classesOf(recipe));
  const agreed = pairs.filter((x) => x.label === x.verdict).length;
  const { kappa, interval } = kappaStats(pairs);
  expect(arm).toMatchObject({
    agreed,
    agreement: agreed / pairs.length,
    agreementInterval: wilson(agreed, pairs.length),
    classes,
    balancedAccuracy: balanced,
  });
  expect(arm.kappa).toBeCloseTo(kappa, 12);
  expect(arm.kappaInterval?.low).toBeCloseTo(interval.low, 12);
  expect(arm.kappaInterval?.high).toBeCloseTo(interval.high, 12);
  expect(classes.map((x) => x.total)).toEqual([pairs.length / 2, pairs.length / 2]);
  return [agreed / pairs.length, ...classes.map(({ hits, total }) => hits / total)]
    .map(percent)
    .join(' / ');
}

it('recomputes the table, both decisions, lost passes and costs from the recorded runs', () => {
  expect(section).toContain(`before the first call on ${data.date}`);
  let developmentGain = 0;
  const expected = runs.map((run) => {
    const holdout = data.entries.includes(run);
    // Equal class sizes make the change in agreement the change in balanced accuracy.
    const difference = (Number(run.challenger.agreed) - Number(run.agreed)) / run.n;
    let changeCell = delta(difference);
    if (holdout) {
      const change = pairedBalancedAccuracy(run.cases);
      const { low, high } = change.interval;
      expect(change.difference).toBeCloseTo(difference, 12);
      changeCell += ` (${percent(low)} to ${percent(high)})`;
      expect(run.change).toEqual(change);
      expect(low).toBeLessThanOrEqual(0);
      expect(high).toBeGreaterThan(0);
      expect(change.tpr < -0.05).toBe(run.model === 'haiku');
      expect(change.tnr).toBeGreaterThan(0);
      if (run.model === 'haiku')
        expect(section).toContain(`Haiku also lost ${percent(-change.tpr)} points`);
    } else if (run.set === 'alce') {
      expect(difference).toBeGreaterThan(0);
      developmentGain += difference;
    } else expect(difference).toBeGreaterThanOrEqual(0);
    return [
      holdout ? 'Holdout' : 'Development',
      run.set === 'alce' ? 'ALCE' : '`hagrid-w4`',
      String(run.n),
      run.model === 'deepseek' ? 'DeepSeek' : 'Haiku',
      cell(run, 'control'),
      cell(run, 'challenger'),
      changeCell,
    ];
  });
  expect(rows.filter(([split]) => split === 'Development' || split === 'Holdout')).toEqual(
    expected,
  );
  const gain = developmentGain / MODELS.length;
  expect(gain).toBeGreaterThanOrEqual(0.03);
  expect(section).toContain(`rose by ${percent(gain)} points`);
  expect(section).toContain(
    'A stricter citation prompt won on development and lost on the holdout; the text did not change.',
  );
  expect(section).toContain(`seed \`${SEED}\` and ${RESAMPLES.toLocaleString('en-US')} draws`);
  expect(section).toContain('five percentage points');
  expect(section).toContain('three percentage points');
  const lost = data.development
    .flatMap((x) => x.cases)
    .filter((x) => x.human && x.control && !x.challenger);
  expect(section).toContain(`the ${lost.length} development verdicts`);
  expect(data.pilot.map((x) => [x.passes, x.n - x.passes])).toEqual(
    Array.from({ length: 4 }, () => [10, 10]),
  );
  const cost = (items: Run[]) =>
    items.reduce((s, x) => s + Number(x.usage['cost']) + Number(x.challenger.usage['cost']), 0);
  const total = cost(runs) + data.pilot.reduce((sum, x) => sum + x.usage.cost, 0);
  expect(section).toContain(
    `USD ${cost(data.entries).toFixed(4)} for holdout and USD ${total.toFixed(4)} in all`,
  );
});

it('counts the development reviews separately from the human labels', () => {
  const { alignment, alce: blind } = data.review;
  for (const [source, review] of [
    [alce, blind],
    [fixture('ragtruth', 'context-alignment'), alignment],
  ] as const) {
    const dev = new Set(
      source.cases.filter((x) => x.split === 'development').map((x) => sha256(x.id)),
    );
    expect(new Set(review.map((x) => x.caseIdHash)).size).toBe(review.length);
    for (const x of review) expect(dev.has(x.caseIdHash)).toBe(true);
  }
  const mistakes = alignment.filter((x) => x.classification === 'judge-error').length;
  expect(page).toContain(
    `${alignment.length} distinct RAGTruth development misses and classified only ${mistakes} as judge errors`,
  );
  const labels = new Map(alce.cases.map((x) => [sha256(x.id), x.label]));
  const agree = blind.filter((x) => labels.get(x.caseIdHash) === x.agent).length;
  const rejected = blind.filter((x) => labels.get(x.caseIdHash) && x.agent === false).length;
  const accepted = blind.filter((x) => !labels.get(x.caseIdHash) && x.agent === true).length;
  expect(section).toContain(`read ${blind.length} development sentences`);
  expect(section).toContain(
    `agreed with ${agree}, rejected ${rejected} stored passes, accepted ${accepted} stored failures and could not judge ${blind.length - agree - rejected - accepted} fragment`,
  );
});

it('gives the actual system counts, group targets and multi-source limit', () => {
  const groups = alce.rules.groups;
  const cutoff = alce.rules.limits.shortcutExclusive;
  expect(section).toContain(`cutoff of ${cutoff.toFixed(2)}`);
  for (const features of Object.values(alce.rules.shortcuts)) {
    expect(features['passages']).toEqual({ auc: 0.5, bestCut: 0.5 });
    expect(Object.keys(features)).toHaveLength(11);
    for (const { auc, bestCut } of Object.values(features))
      expect(Math.max(auc, bestCut)).toBeLessThan(cutoff);
  }
  expect(section).toContain(`split the ${groups} groups`);
  expect(section).toContain(
    `targets are ${Math.floor(groups / 4)} slots per label for development and ${Math.ceil((3 * groups) / 4)} for holdout`,
  );
  const multiple = alce.cases.filter(
    (x) => x.split === 'holdout' && Object.hasOwn(x.fields, 'output.retrievedContexts.1'),
  );
  expect(section).toContain(`Only ${multiple.length} holdout sentences cite multiple passages`);
  const systems = ['shot2-ndoc5-42-azure.json:', 'rerank:', 'interact_', 'vicuna-13b-rigorous'];
  const counts = systems.map((system) =>
    ['asqa', 'eli5'].flatMap((task) =>
      ['development', 'holdout'].map(
        (split) =>
          alce.cases.filter(
            (x) => x.id.startsWith(`alce-${task}-`) && x.id.includes(system) && x.split === split,
          ).length,
      ),
    ),
  );
  expect(
    rows
      .filter(([name]) => name?.startsWith('GPT-') || name?.startsWith('Vicuna'))
      .map((row) => row.slice(1).map(Number)),
  ).toEqual(counts);
});
