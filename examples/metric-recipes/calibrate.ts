// A person runs this file with an explicitly supplied model module. No CI entry calls main.
import { existsSync, lstatSync } from 'node:fs';
import { open, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ModelClient } from '@trialkit/core';
import {
  canonicalJson,
  describeValue,
  errorMessage,
  isPlainObject,
  sha256Hex,
} from '@trialkit/core/util';
import {
  calibrateRecipe,
  checkFixture,
  type LoadedRecipe,
  type RecipeReport,
  readFixtures,
  recipeOf,
  type Settings,
  type Split,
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
  model: string;
  settings: Settings;
  recipes: {
    id: string;
    template: string;
    templateHash: string;
    requestsHash: string;
    fixtureHash: string;
  }[];
}

const sha256 = async (text: string) => `sha256:${await sha256Hex(text)}`;

/** With no fixture there is nothing to freeze, and an empty report would count as complete. */
function requireFixtures(fixtures: readonly LoadedRecipe[]): void {
  if (fixtures.length === 0) throw new TypeError('fixtures must be a nonempty array');
}

/** Checks every fixture, then hashes what the judges would send: the requests, not a copy of the prompt. */
export async function snapshotOf(
  fixtures: readonly LoadedRecipe[],
  model: ModelClient,
  settings: Settings,
): Promise<Snapshot> {
  requireFixtures(fixtures);
  canonicalJson(settings); // Programmatic callers also pass JSON settings.
  const recipes: Snapshot['recipes'] = [];
  for (const { fixture, fixtureHash } of fixtures) {
    const requests = await checkFixture(fixture, settings);
    const { template } = recipeOf(fixture.id);
    recipes.push({
      id: fixture.id,
      template: `${template.id}@${template.version}`,
      templateHash: await sha256(canonicalJson(template)),
      requestsHash: await sha256(canonicalJson(requests)),
      fixtureHash,
    });
  }
  return { model: model.id, settings, recipes };
}

/** Freeze before holdout: the snapshot must equal the one that development saved. */
export async function freezeSnapshot(snapshot: Snapshot, split: Split, freezePath: string) {
  if (split === 'development' && !existsSync(freezePath)) {
    await writeFile(freezePath, `${JSON.stringify(snapshot, null, 2)}\n`, { flag: 'wx' });
  }
  const frozen: unknown = JSON.parse(await readFile(freezePath, 'utf8'));
  if (canonicalJson(frozen) !== canonicalJson(snapshot)) {
    throw new Error(
      'Frozen model, settings, templates, requests or fixtures changed; do not tune on holdout',
    );
  }
}

export interface RunReport extends Snapshot {
  split: Split;
  complete: boolean;
  reports: RecipeReport[];
}

/** Calibrates the snapshot's judges on one split, calling `onRecipe` as each recipe finishes. */
export async function calibrateRecipes(
  fixtures: readonly LoadedRecipe[],
  model: ModelClient,
  snapshot: Snapshot,
  split: Split,
  onRecipe?: (report: RecipeReport) => void,
): Promise<RunReport> {
  requireFixtures(fixtures);
  const reports: RecipeReport[] = [];
  for (const { fixture } of fixtures) {
    const report = await calibrateRecipe(fixture, model, snapshot.settings, split);
    reports.push(report);
    onRecipe?.(report);
  }
  return { ...snapshot, split, complete: reports.every((report) => report.complete), reports };
}

async function main() {
  const [modulePath, split, freezePath, reportPath, ...extra] = process.argv.slice(2);
  if (
    !(modulePath && (split === 'development' || split === 'holdout') && freezePath && reportPath) ||
    extra.length > 0
  ) {
    throw new Error(
      'Usage: node examples/metric-recipes/calibrate.ts MODEL_MODULE development|holdout FREEZE_JSON REPORT_JSON',
    );
  }
  // A person selects this module at run time; a static import cannot name their client.
  const supplied = (await import(pathToFileURL(resolve(modulePath)).href)) as {
    model: ModelClient;
    settings: unknown;
  };
  const settings = settingsFrom(supplied.settings);
  if (!supplied.model) {
    throw new TypeError('The supplied module must export model');
  }
  // Windows exclusive create can follow a dangling symlink; refuse that entry first.
  if (lstatSync(reportPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`reportPath must not already exist, got ${describeValue(reportPath)}`);
  }
  const stream = await open(reportPath, 'wx');
  const completed: RecipeReport[] = [];
  try {
    let text: string;
    let failure: Error | undefined;
    let snapshot: Snapshot | undefined;
    try {
      const fixtures = await readFixtures();
      snapshot = await snapshotOf(fixtures, supplied.model, settings);
      await freezeSnapshot(snapshot, split, freezePath);
      const report = await calibrateRecipes(fixtures, supplied.model, snapshot, split, (done) =>
        completed.push(done),
      );
      if (!report.complete)
        throw new Error(
          'Calibration is incomplete: require full n and zero errors; inspect the saved report',
        );
      text = JSON.stringify(report, null, 2);
    } catch (error) {
      text = JSON.stringify(
        { ...snapshot, split, error: `Error: ${errorMessage(error)}`, completed },
        null,
        2,
      );
      failure = new Error('Calibration failed; inspect the saved failure record', { cause: error });
    }
    await stream.writeFile(`${text}\n`);
    if (failure) throw failure;
    // Where the two orders of the pairwise judge disagreed, its tie is position bias.
    for (const done of completed.filter(({ id }) => recipeOf(id).calls > 1)) {
      const ids = done.orderFlips.length > 0 ? `: ${done.orderFlips.join(', ')}` : '';
      process.stdout.write(`${done.id}: ${done.orderFlips.length} order flips${ids}\n`);
    }
    process.stdout.write(
      `Saved ${reportPath}. Inspect every disagreement. This is smoke calibration, not accuracy validation.\n`,
    );
  } finally {
    await stream.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
