// A person runs this file with an explicitly supplied model module. No CI entry calls main.
import { existsSync, lstatSync, statSync } from 'node:fs';
import { open, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type DecisionClient, type ModelClient, wilson } from '@trialkit/core';
import {
  canonicalJson,
  describeValue,
  errorMessage,
  isPlainObject,
  sha256Hex,
} from '@trialkit/core/util';
import {
  type Client,
  calibrateRecipe,
  checkDecisionFixture,
  checkFixture,
  checkHybridFixture,
  type DecisionSetIdentity,
  type HybridIdentity,
  type LoadedRecipe,
  type Mode,
  pilotFixtures,
  type Recipe,
  type RecipeFixture,
  type RecipeReport,
  type Run,
  readFixtureFolders,
  readFixtures,
  recipeOf,
  type Settings,
  type Split,
  trialCount,
} from './recipes.ts';

/** Validates and copies the settings that the supplied module exports: flat JSON, so a report can hold them. */
export function settingsFrom(value: unknown): Settings {
  if (!isPlainObject(value)) {
    throw new TypeError(`settings must be a JSON object, got ${describeValue(value)}`);
  }
  const entries: [string, unknown][] = [];
  for (const key of Reflect.ownKeys(value)) {
    if (!(typeof key === 'string' && key.isWellFormed())) {
      throw new TypeError(`settings keys must be well-formed strings, got ${describeValue(key)}`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable) {
      throw new TypeError(`settings.${key} must be enumerable, got ${describeValue(descriptor)}`);
    }
    const setting = value[key];
    const valid =
      setting === null ||
      (typeof setting === 'string' && setting.isWellFormed()) ||
      typeof setting === 'boolean' ||
      (typeof setting === 'number' && Number.isFinite(setting));
    if (!valid) {
      throw new TypeError(
        `settings.${key} must be a well-formed string, finite number, boolean or null, got ${describeValue(setting)}`,
      );
    }
    entries.push([key, setting]);
  }
  return Object.fromEntries(entries) as Settings;
}

/** What a holdout run must find unchanged: the model, the settings, and for each recipe its template, the requests that its judge sends and its fixture. */
export interface Snapshot {
  model?: string;
  extractor?: string;
  decisions?: string;
  fallback?: string;
  settings: Settings;
  trials?: number;
  recipes: ({
    id: string;
    template: string;
    templateHash: string;
    requestsHash: string;
    fixtureHash: string;
    replyModels?: string[];
    extractorReplyModels?: string[];
  } & Partial<DecisionSetIdentity> &
    Partial<HybridIdentity>)[];
}

/** What a failed run says when a recipe has an unscored case or an error. */
const INCOMPLETE =
  'Calibration is incomplete: require every case scored and zero errors; inspect the saved report';

const sha256 = async (text: string) => `sha256:${await sha256Hex(text)}`;

/** With no fixture there is nothing to freeze, and an empty report would count as complete. */
function requireFixtures(fixtures: readonly LoadedRecipe[]): void {
  if (fixtures.length === 0) throw new TypeError('fixtures must be a nonempty array');
}

/** The hash of every request that the judge sends for a fixture under the settings, after the check of each case. */
export async function requestsHashOf(fixture: RecipeFixture, settings: Settings): Promise<string> {
  return sha256(canonicalJson(await checkFixture(fixture, settings)));
}

/** The local check of the decision or hybrid path of a fixture; a text model has none. */
function checkedFixture(model: Client, fixture: RecipeFixture, settings: Settings) {
  if ('extractor' in model) {
    return checkHybridFixture(fixture, settings, model.fallback !== undefined);
  }
  return 'decide' in model ? checkDecisionFixture(fixture, settings) : undefined;
}

/** The ids that a freeze records for the clients of a run. */
function clientIds(
  model: Client,
): Pick<Snapshot, 'model' | 'extractor' | 'decisions' | 'fallback'> {
  if ('extractor' in model) {
    return {
      extractor: model.extractor.id,
      decisions: model.decisions.id,
      ...(model.fallback && { fallback: model.fallback.id }),
    };
  }
  return 'decide' in model ? { decisions: model.id } : { model: model.id };
}

/** Checks every fixture, then hashes what the judges would send: the requests, not a copy of the prompt. */
export async function snapshotOf(
  fixtures: readonly LoadedRecipe[],
  model: Client,
  settings: Settings,
  trials = 1,
): Promise<Snapshot> {
  requireFixtures(fixtures);
  const count = trialCount(trials);
  canonicalJson(settings); // Programmatic callers also pass JSON settings.
  const recipes: Snapshot['recipes'] = [];
  for (const { fixture, fixtureHash } of fixtures) {
    const checked = await checkedFixture(model, fixture, settings);
    const requestsHash = checked
      ? await sha256(canonicalJson(checked.requests))
      : await requestsHashOf(fixture, settings);
    const { template } = recipeOf(fixture.id);
    recipes.push({
      id: fixture.id,
      template: `${template.id}@${template.version}`,
      templateHash: await sha256(canonicalJson(template)),
      requestsHash,
      fixtureHash,
      ...checked?.decisionSet,
      ...checked?.hybrid,
    });
  }
  return {
    ...clientIds(model),
    ...(count > 1 && { trials: count }),
    settings,
    recipes,
  };
}

/** Reply models become known only after development calls. Copy only a validated pin. */
function copyPins(compared: Snapshot, frozen: unknown): void {
  if (!(isPlainObject(frozen) && Array.isArray(frozen['recipes']))) return;
  for (const [index, row] of compared.recipes.entries()) {
    const saved: unknown = frozen['recipes'][index];
    for (const field of ['replyModels', 'extractorReplyModels'] as const) {
      const models: unknown = isPlainObject(saved) ? saved[field] : undefined;
      if (
        row[field] === undefined &&
        Array.isArray(models) &&
        models.every((value) => typeof value === 'string')
      ) {
        row[field] = models;
      }
    }
  }
}

/** A hybrid freeze pins the reply models of both stages. */
function missingPins(snapshot: Snapshot, rows: Snapshot['recipes']): boolean {
  return rows.some(
    (row) =>
      row.replyModels === undefined ||
      (snapshot.extractor !== undefined && row.extractorReplyModels === undefined),
  );
}

/**
 * Refuses a run that the freeze forbids, and writes nothing: the snapshot must equal the freeze that
 * development saved, and a holdout without that freeze has no file to read. A development run
 * without a freeze has nothing to compare.
 */
export async function checkFreeze(
  snapshot: Snapshot,
  split: Split,
  freezePath: string,
): Promise<Snapshot> {
  if (split === 'development' && !existsSync(freezePath)) return snapshot;
  const frozen: unknown = JSON.parse(await readFile(freezePath, 'utf8'));
  const compared = { ...snapshot, recipes: snapshot.recipes.map((row) => ({ ...row })) };
  if (snapshot.decisions !== undefined) copyPins(compared, frozen);
  if (canonicalJson(frozen) !== canonicalJson(compared)) {
    throw new Error(
      'Frozen model, settings, templates, requests or fixtures changed; do not tune on holdout',
    );
  }
  if (
    split === 'holdout' &&
    snapshot.decisions !== undefined &&
    missingPins(snapshot, compared.recipes)
  ) {
    throw new Error(
      'Frozen decision reply models are missing; complete development before holdout',
    );
  }
  return compared;
}

/** Freeze before holdout: development saves the snapshot when no freeze exists, and each run checks it. */
export async function freezeSnapshot(snapshot: Snapshot, split: Split, freezePath: string) {
  await checkFreeze(snapshot, split, freezePath);
  if (split === 'development' && !existsSync(freezePath)) {
    await writeFile(freezePath, `${JSON.stringify(snapshot, null, 2)}\n`, { flag: 'wx' });
  }
}

export interface RunReport extends Snapshot {
  split: Mode;
  complete: boolean;
  reports: RecipeReport[];
}

/** A pin is the list of models that answered; a complete run must match it exactly. */
function changedPin(pinned: string[] | undefined, observed: string[], complete: boolean): boolean {
  if (pinned === undefined) return false;
  return complete
    ? canonicalJson(pinned) !== canonicalJson(observed)
    : observed.some((replyModel) => !pinned.includes(replyModel));
}

/** The client whose frozen reply models changed, the decision client first. */
function changedClient(
  row: Snapshot['recipes'][number] | undefined,
  report: RecipeReport,
): 'decision' | 'extractor' | undefined {
  if (changedPin(row?.replyModels, report.replyModels, report.complete)) return 'decision';
  const extractor = changedPin(
    row?.extractorReplyModels,
    report.extractorReplyModels ?? [],
    report.complete,
  );
  return extractor ? 'extractor' : undefined;
}

/** Calibrates the snapshot's judges as `run` says, calling `onRecipe` as each recipe finishes. */
export async function calibrateRecipes(
  fixtures: readonly LoadedRecipe[],
  model: Client,
  snapshot: Snapshot,
  run: Run,
  onRecipe?: (report: RecipeReport) => void,
): Promise<RunReport> {
  requireFixtures(fixtures);
  if ((snapshot.trials ?? 1) !== trialCount(run.trials)) {
    throw new TypeError('trials must match the frozen trial count');
  }
  const reports: RecipeReport[] = [];
  for (const { fixture } of fixtures) {
    const report = await calibrateRecipe(fixture, model, snapshot.settings, run);
    reports.push(report);
    onRecipe?.(report);
    const changed =
      snapshot.decisions === undefined
        ? undefined
        : changedClient(
            snapshot.recipes.find((candidate) => candidate.id === fixture.id),
            report,
          );
    if (changed !== undefined) {
      const incomplete = report.complete ? '' : `; ${INCOMPLETE}`;
      throw new Error(
        `${fixture.id}: frozen ${changed} reply models changed; do not tune on holdout${incomplete}`,
      );
    }
  }
  return {
    ...snapshot,
    recipes: snapshot.recipes.map((row) => {
      if (snapshot.decisions === undefined) return row;
      const done = reports.find((report) => report.id === row.id);
      return {
        ...row,
        replyModels: done?.replyModels ?? [],
        ...(snapshot.extractor !== undefined && {
          extractorReplyModels: done?.extractorReplyModels ?? [],
        }),
      };
    }),
    split: run.mode,
    complete: reports.every((report) => report.complete),
    reports,
  };
}

// --- The command line --------------------------------------------------------------------------

/** The id prefix of a decision client that asks a text model: its probabilities are 1, 0 or 0.5. */
const TEXT_DECISIONS = 'text-decisions:';

/** The most calls at the same time: more makes rate-limit errors likely, and a run needs none. */
export const MAX_CONCURRENCY = 32;

const USAGE = [
  'Usage: node examples/metric-recipes/calibrate.ts MODEL_MODULE development|holdout FREEZE_JSON REPORT_JSON [OPTIONS]',
  '       node examples/metric-recipes/calibrate.ts MODEL_MODULE pilot REPORT_JSON [OPTIONS]',
  `Options: --fixtures DIR (can repeat), --concurrency N (1 to ${MAX_CONCURRENCY}, default 1), --trials N (odd 1 to 9, default 1)`,
].join('\n');

export interface Arguments {
  modulePath: string;
  run: Run;
  /** Where a development or holdout run keeps its freeze. The pilot has none. */
  freezePath?: string;
  reportPath: string;
  /** The folders of fixtures. None means the shipped fixtures. */
  fixtures: string[];
}

/** The text after the option at `index`, or a refusal when there is none. */
function valueAfter(argv: readonly string[], index: number): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new TypeError(`${argv[index]} needs a value`);
  }
  return value;
}

/** The options and the positional arguments of the command line, with the options checked. */
function readOptions(argv: readonly string[]) {
  const positional: string[] = [];
  const fixtures: string[] = [];
  const single: { '--concurrency'?: string; '--trials'?: string } = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? '';
    if (!argument.startsWith('--')) {
      positional.push(argument);
    } else if (argument === '--fixtures') {
      fixtures.push(valueAfter(argv, index));
      index += 1;
    } else if (argument === '--concurrency' || argument === '--trials') {
      const value = valueAfter(argv, index);
      if (single[argument] !== undefined) throw new TypeError(`${argument} is given twice`);
      single[argument] = value;
      index += 1;
    } else {
      throw new TypeError(`Unknown option ${describeValue(argument)}`);
    }
  }
  return {
    positional,
    fixtures,
    concurrency: single['--concurrency'],
    trials: single['--trials'],
  };
}

/** The number of calls at the same time: one to three digits, from 1 to `MAX_CONCURRENCY`. Default 1. */
function concurrencyOf(text: string | undefined): number {
  if (text === undefined) return 1;
  const value = /^[0-9]{1,3}$/.test(text) ? Number(text) : Number.NaN;
  if (!(Number.isInteger(value) && value >= 1 && value <= MAX_CONCURRENCY)) {
    throw new RangeError(
      `--concurrency must be an integer from 1 to ${MAX_CONCURRENCY}, got ${describeValue(text)}`,
    );
  }
  return value;
}

/** Reads the arguments of the command, and refuses a bad one before the command does anything. */
export function parseArguments(argv: readonly string[]): Arguments {
  const { positional, fixtures, concurrency, trials } = readOptions(argv);
  const [modulePath, mode, ...rest] = positional;
  for (const folder of fixtures) {
    if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
      throw new TypeError(`--fixtures must name a folder, got ${describeValue(folder)}`);
    }
  }
  const count = trialCount(trials);
  const run = (value: Mode): Run => ({
    mode: value,
    concurrency: concurrencyOf(concurrency),
    ...(count > 1 && { trials: count }),
  });
  if (modulePath && mode === 'pilot' && rest.length === 1) {
    return { modulePath, run: run(mode), reportPath: rest[0] as string, fixtures };
  }
  if (modulePath && (mode === 'development' || mode === 'holdout') && rest.length === 2) {
    const [freezePath, reportPath] = rest as [string, string];
    // The report is reserved before the freeze is saved: one file for both spoils the run.
    if (resolve(freezePath) === resolve(reportPath)) {
      throw new TypeError(
        `FREEZE_JSON and REPORT_JSON must name different files, got ${describeValue(freezePath)} and ${describeValue(reportPath)}`,
      );
    }
    return { modulePath, run: run(mode), freezePath, reportPath, fixtures };
  }
  throw new Error(USAGE);
}

// --- The summary of a run ----------------------------------------------------------------------

/** The rate of a class: of the cases that a human gave the class, the share that the judge did too. */
export interface ClassRate {
  name: string;
  hits: number;
  total: number;
  /** `undefined` when no human gave the class. */
  rate: number | undefined;
  low: number;
  high: number;
}

export interface BalancedAccuracy {
  rate: number;
  low: number;
  high: number;
}

/** The classes of a recipe: `true` and `false` for a verdict, else its labels. `key` is in `confusion`. */
export function classesOf(recipe: Recipe): { name: string; key: string }[] {
  return recipe.labels.length === 0
    ? [
        { name: 'TPR', key: 'true' },
        { name: 'TNR', key: 'false' },
      ]
    : recipe.labels.map((label) => ({ name: label, key: label }));
}

/**
 * The mean of the rates, when at least two classes have one. Its interval joins the intervals of the
 * rates as Newcombe's hybrid-score method does for a difference ("The summary of a run" in
 * spec/calibration.md). The sums run in class order, so both languages give the same bits.
 */
function balancedAccuracy(rows: readonly ClassRate[]): BalancedAccuracy | undefined {
  const rated = rows.filter((row): row is ClassRate & { rate: number } => row.rate !== undefined);
  const count = rated.length;
  if (count < 2) return undefined;
  let sum = 0;
  let below = 0;
  let above = 0;
  for (const { rate, low, high } of rated) {
    sum += rate;
    below += (rate - low) * (rate - low);
    above += (high - rate) * (high - rate);
  }
  const mean = sum / count;
  return {
    rate: mean,
    low: mean - Math.sqrt(below) / count,
    high: mean + Math.sqrt(above) / count,
  };
}

/** The rate of each class from `confusion[human][judge]`, and the balanced accuracy. */
export function classRates(
  confusion: Record<string, Record<string, number>>,
  classes: readonly { name: string; key: string }[],
): { classes: ClassRate[]; balanced: BalancedAccuracy | undefined } {
  const rows = classes.map(({ name, key }): ClassRate => {
    const row = confusion[key] ?? {};
    const hits = row[key] ?? 0;
    const total = Object.values(row).reduce((sum, count) => sum + count, 0);
    const { low, high } = wilson(hits, total);
    return { name, hits, total, rate: total === 0 ? undefined : hits / total, low, high };
  });
  return { classes: rows, balanced: balancedAccuracy(rows) };
}

/** A number with three decimals, rounded half up on its exact value: `n/a` for none. */
export const fixed = (value: number | null | undefined, digits = 3) =>
  value == null || Number.isNaN(value) ? 'n/a' : value.toFixed(digits);

const span = (low: number, high: number) => `${fixed(low)} to ${fixed(high)}`;

/** The three lines that a command prints for a recipe: the agreement, the rates, the usage. */
export function summaryLines(report: RecipeReport): string[] {
  const { id, n, errors, agreement, agreementInterval, kappa, usage } = report;
  const verdicts =
    n === 0
      ? `n 0, errors ${errors.length}, agreement n/a, kappa n/a`
      : `n ${n}, errors ${errors.length}, agreement ${fixed(agreement)} (${span(agreementInterval.low, agreementInterval.high)}), kappa ${fixed(kappa)}`;
  const { classes, balanced } = classRates(report.confusion, classesOf(recipeOf(id)));
  const rates = classes.map(({ name, hits, total, rate, low, high }) =>
    rate === undefined
      ? `${name} n/a (0/0)`
      : `${name} ${fixed(rate)} (${span(low, high)}; ${hits}/${total})`,
  );
  rates.push(
    balanced === undefined
      ? 'balanced accuracy n/a'
      : `balanced accuracy ${fixed(balanced.rate)} (${span(balanced.low, balanced.high)})`,
  );
  const cost = usage.cost === undefined ? 'n/a' : `$${fixed(usage.cost, 4)}`;
  const fallbackIds = (report.decisionResults ?? [])
    .filter(({ fallback }) => fallback !== undefined)
    .map(({ caseId }) => caseId);
  return [
    `${id}: ${verdicts}`,
    `${id}: ${rates.join(', ')}`,
    `${id}: tokens in ${usage.inputTokens}, out ${usage.outputTokens}, reasoning ${usage.reasoningTokens ?? 'n/a'}, cost ${cost}`,
    ...(fallbackIds.length > 0
      ? [
          `${id}: fallback decided ${fallbackIds.length} of ${n} cases`,
          `${id}: fallback cases: ${fallbackIds.join(', ')}`,
        ]
      : []),
    ...(report.trialAgreement
      ? [
          `${id}: trials ${report.trials}, unanimous ${fixed(report.trialAgreement.rate)} (${report.trialAgreement.unanimous}/${report.trialAgreement.n})`,
        ]
      : []),
  ];
}

/** What a complete run prints: the summary of each recipe, the order flips and where the report is. */
function printSummary(
  completed: readonly RecipeReport[],
  reportPath: string,
  smoke: boolean,
  snapshot: Snapshot,
) {
  for (const done of completed) {
    for (const line of summaryLines(done)) process.stdout.write(`${line}\n`);
  }
  // Where the two orders of the pairwise judge disagreed, its tie is position bias.
  for (const done of completed.filter(({ id }) => recipeOf(id).calls > 1)) {
    const ids = done.orderFlips.length > 0 ? `: ${done.orderFlips.join(', ')}` : '';
    process.stdout.write(`${done.id}: ${done.orderFlips.length} order flips${ids}\n`);
  }
  if (snapshot.extractor !== undefined && snapshot.decisions?.startsWith(TEXT_DECISIONS)) {
    process.stdout.write(
      `Hybrid wiring: extractor ${snapshot.extractor}, decisions ${snapshot.decisions}. A text-model decision step gives probabilities of 1, 0 or 0.5; it is not a probability-calibrated decision model.\n`,
    );
  }
  const note = smoke ? ' This is smoke calibration, not accuracy validation.' : '';
  process.stdout.write(`Saved ${reportPath}. Inspect every disagreement.${note}\n`);
}

/** The fixtures that the command reads: those of the folders, or the shipped ones; the pilot's three. */
async function fixturesOf({ fixtures, run }: Arguments): Promise<LoadedRecipe[]> {
  const loaded = fixtures.length > 0 ? await readFixtureFolders(fixtures) : await readFixtures();
  return run.mode === 'pilot' ? pilotFixtures(loaded) : loaded;
}

/**
 * The model and the settings that the supplied module exports. A person selects the module at run
 * time, so a static import cannot name it.
 */
async function suppliedModule(modulePath: string): Promise<{ client: Client; settings: Settings }> {
  const imported: object = await import(pathToFileURL(resolve(modulePath)).href);
  const hasModel = 'model' in imported;
  const hasDecisions = 'decisions' in imported;
  if (hasModel === hasDecisions) {
    throw new TypeError(
      `The supplied module must export exactly one of model or decisions; got ${hasModel ? 'both' : 'neither'}`,
    );
  }
  const hybrid = 'extractor' in imported;
  if (hybrid && hasModel) {
    throw new TypeError(
      'The supplied module exports extractor with model; hybrid mode needs extractor and decisions',
    );
  }
  if ('fallback' in imported && !hybrid) {
    throw new TypeError(
      'The supplied module exports fallback without extractor; fallback is for hybrid mode',
    );
  }
  if (!('settings' in imported)) throw new TypeError('The supplied module must export settings');
  const supplied = imported as {
    model: ModelClient;
    extractor: ModelClient;
    decisions: DecisionClient;
    fallback?: ModelClient;
    settings: unknown;
  };
  const settings = settingsFrom(supplied.settings);
  if (hybrid) {
    const { extractor, decisions, fallback } = supplied;
    return { client: { extractor, decisions, ...(fallback && { fallback }) }, settings };
  }
  return { client: hasModel ? supplied.model : supplied.decisions, settings };
}

async function main() {
  const args = parseArguments(process.argv.slice(2));
  const { modulePath, reportPath, run } = args;
  const { client, settings } = await suppliedModule(modulePath);
  // Whatever can refuse the run without a model call comes before the report exists: a refused run
  // leaves no file, so its report path stays free.
  const fixtures = await fixturesOf(args);
  const smoke = !fixtures.some(({ fixture }) => fixture.real === true);
  let snapshot = await snapshotOf(fixtures, client, settings, run.trials);
  // The pilot reads and writes no freeze.
  const freeze =
    run.mode === 'pilot' || args.freezePath === undefined
      ? undefined
      : { split: run.mode, path: args.freezePath };
  if (freeze) snapshot = await checkFreeze(snapshot, freeze.split, freeze.path);
  // Windows exclusive create can follow a dangling symlink; refuse that entry first.
  if (lstatSync(reportPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`reportPath must not already exist, got ${describeValue(reportPath)}`);
  }
  const stream = await open(reportPath, 'wx');
  const completed: RecipeReport[] = [];
  try {
    let text: string;
    let failure: Error | undefined;
    try {
      if (freeze) await freezeSnapshot(snapshot, freeze.split, freeze.path);
      const report = await calibrateRecipes(fixtures, client, snapshot, run, (done) =>
        completed.push(done),
      );
      if (!report.complete) throw new Error(INCOMPLETE);
      if (freeze?.split === 'development' && snapshot.decisions !== undefined) {
        await checkFreeze(snapshot, 'development', freeze.path);
        await writeFile(
          freeze.path,
          `${JSON.stringify({ ...snapshot, recipes: report.recipes }, null, 2)}\n`,
        );
      }
      text = JSON.stringify(report, null, 2);
    } catch (error) {
      text = JSON.stringify(
        { ...snapshot, split: run.mode, error: `Error: ${errorMessage(error)}`, completed },
        null,
        2,
      );
      failure = new Error('Calibration failed; inspect the saved failure record', { cause: error });
    }
    await stream.writeFile(`${text}\n`);
    if (failure) throw failure;
    printSummary(completed, reportPath, smoke, snapshot);
  } finally {
    await stream.close();
  }
}

if (import.meta.main) await main();
