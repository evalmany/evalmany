// Picks the threshold of a hybrid judge from a development report (spec/calibration.md).
// Run: node examples/metric-recipes/threshold.ts DEVELOPMENT_REPORT_JSON [--recipe ID]
// It prints the sweep and the pick and writes nothing. Never run it on a holdout report.
import { readFile } from 'node:fs/promises';
import { describeValue } from '@trialkit/core/util';
import { fixed } from './calibrate.ts';

/** The thresholds that the sweep tries: 0.05 to 1.00 in steps of 0.05. */
export const GRID = [
  0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9,
  0.95, 1,
] as const;
/** The index of the default threshold of the judge, 0.5. */
const DEFAULT_STEP = GRID.indexOf(0.5);

const USAGE =
  'Usage: node examples/metric-recipes/threshold.ts DEVELOPMENT_REPORT_JSON [--recipe ID]';

interface Question {
  name?: unknown;
  probabilities?: { yes?: unknown };
}

interface RecipeReport {
  id: string;
  trials?: number;
  results: { caseId: string; human: unknown }[];
  decisionResults: { caseId: string; questions: Question[] }[];
}

interface Report {
  split?: unknown;
  complete?: unknown;
  settings?: { items?: unknown };
  reports?: Partial<RecipeReport>[];
}

export interface Sweep {
  threshold: number;
  truePasses: number;
  trueFails: number;
}

export interface Pick {
  id: string;
  cases: number;
  passes: number;
  fails: number;
  sweep: Sweep[];
  picked: number;
  balanced: number;
}

/** The recipe report to sweep, after the checks of the whole report. */
function recipeOf(report: Report, recipe: string | undefined): RecipeReport {
  if (report.split !== 'development') {
    throw new Error(
      'The report is not a development report; pick the threshold on development data, never on holdout',
    );
  }
  if (report.complete !== true) {
    throw new Error(
      'The report is not complete; pick the threshold on the report of a complete development run',
    );
  }
  const named = (report.reports ?? []).filter(
    (row): row is RecipeReport => row.decisionResults !== undefined,
  );
  if (recipe === undefined) {
    const [only] = named;
    if (named.length !== 1 || only === undefined) {
      const ids = named.map(({ id }) => id).join(', ');
      throw new Error(
        `Name the recipe with --recipe; the report has ${named.length} with decision results: ${ids || 'none'}`,
      );
    }
    return only;
  }
  const found = named.find(({ id }) => id === recipe);
  if (found === undefined) {
    throw new Error(`${recipe}: the report has no such recipe with decision results`);
  }
  return found;
}

/** The yes probability of each check of a case. */
function yesOf(id: string, caseId: string, questions: readonly Question[]): number[] {
  return questions.map(({ name, probabilities }) => {
    const yes = probabilities?.yes;
    if (typeof yes !== 'number' || !(yes >= 0 && yes <= 1)) {
      throw new Error(
        `${id}: case ${caseId} question ${String(name)} has no finite yes probability from 0 to 1`,
      );
    }
    return yes;
  });
}

/** The pick is for sentences, the default: a report with no `settings.items` is one. */
function checkSentences(report: Report, id: string): void {
  const items = report.settings?.items;
  if (items != null && items !== 'sentences') {
    throw new Error(
      `${id}: the threshold pick is for runs with settings.items "sentences" (the default); claims decide by a fixed band`,
    );
  }
}

/**
 * The sweep of the grid over a development report, and the threshold that it picks. A case passes at
 * a threshold `t` when each of its yes/no checks has a yes probability of at least `t`, which is
 * what the judge does with that threshold for `sentences`. Claims decide by a fixed band, so a
 * report of claims is refused. The pick maximizes balanced accuracy. Among ties it takes the
 * threshold nearest to 0.5 in grid steps, the higher on a tie.
 */
export function pickThreshold(report: Report, recipe?: string): Pick {
  const chosen = recipeOf(report, recipe);
  const { id } = chosen;
  if (chosen.trials !== undefined) {
    throw new Error(`${id}: the report has trials; pick the threshold on a single-trial run`);
  }
  if (id !== 'faithfulness') {
    throw new Error(`${id}: the threshold pick is for faithfulness only`);
  }
  checkSentences(report, id);
  const decided = new Map(chosen.decisionResults.map((entry) => [entry.caseId, entry.questions]));
  const passes: number[][] = [];
  const fails: number[][] = [];
  for (const { caseId, human } of chosen.results) {
    if (typeof human !== 'boolean') {
      throw new TypeError(
        `${id}: a verdict recipe has boolean human labels, got ${describeValue(human)}`,
      );
    }
    const questions = decided.get(caseId);
    if (questions === undefined) throw new Error(`${id}: case ${caseId} has no decision result`);
    if (questions.length === 0) throw new Error(`${id}: case ${caseId} has no decision questions`);
    (human ? passes : fails).push(yesOf(id, caseId, questions));
  }
  if (passes.length === 0 || fails.length === 0) {
    throw new Error(
      `${id}: the threshold needs at least one human pass and one human fail, got ${passes.length} and ${fails.length}`,
    );
  }
  const sweep = GRID.map((threshold) => ({
    threshold,
    truePasses: passes.filter((yes) => Math.min(...yes) >= threshold).length,
    trueFails: fails.filter((yes) => Math.min(...yes) < threshold).length,
  }));
  // Balanced accuracy is (truePasses / passes + trueFails / fails) / 2. Compare it as the whole
  // number truePasses * fails + trueFails * passes, so that ties are exact. Then prefer the
  // threshold nearest to 0.5, then the higher one.
  const keys = sweep.map(({ truePasses, trueFails }, index) => [
    truePasses * fails.length + trueFails * passes.length,
    -Math.abs(index - DEFAULT_STEP),
    index,
  ]);
  const later = (a: number[], b: number[]) =>
    a.reduce((diff, value, i) => diff || value - (b[i] ?? 0), 0);
  const [, , best = 0] = keys.reduce((top, key) => (later(key, top) > 0 ? key : top));
  const row = sweep[best] as Sweep;
  return {
    id,
    cases: passes.length + fails.length,
    passes: passes.length,
    fails: fails.length,
    sweep,
    picked: row.threshold,
    balanced: (row.truePasses / passes.length + row.trueFails / fails.length) / 2,
  };
}

/** What the command prints: the counts, one line for each threshold, and the pick. */
export function thresholdLines(result: Pick): string[] {
  const { id, passes, fails } = result;
  const lines = [
    `${id}: ${result.cases} development cases, ${passes} human passes, ${fails} human fails`,
  ];
  for (const { threshold, truePasses, trueFails } of result.sweep) {
    const balanced = (truePasses / passes + trueFails / fails) / 2;
    lines.push(
      `${id}: threshold ${threshold.toFixed(2)}: TPR ${truePasses}/${passes}, TNR ${trueFails}/${fails}, balanced accuracy ${fixed(balanced)}`,
    );
  }
  lines.push(
    `${id}: picked threshold ${result.picked.toFixed(2)} (balanced accuracy ${fixed(result.balanced)})`,
    `Set settings.threshold to ${result.picked.toFixed(2)} in the model module and run development again. Never pick a threshold from holdout data.`,
  );
  return lines;
}

async function main(argv: readonly string[]) {
  const arguments_ = [...argv];
  let recipe: string | undefined;
  const flag = arguments_.indexOf('--recipe');
  if (flag >= 0) {
    recipe = arguments_[flag + 1];
    if (recipe === undefined || recipe.startsWith('--'))
      throw new TypeError('--recipe needs a value');
    arguments_.splice(flag, 2);
  }
  const [path, ...rest] = arguments_;
  if (path === undefined || rest.length > 0) throw new TypeError(USAGE);
  const report = JSON.parse(await readFile(path, 'utf8')) as Report;
  process.stdout.write(`${thresholdLines(pickThreshold(report, recipe)).join('\n')}\n`);
}

if (import.meta.main) await main(process.argv.slice(2));
