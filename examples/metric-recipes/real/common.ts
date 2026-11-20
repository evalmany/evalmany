// What every converter of this folder shares. A converter turns one public dataset into the fixtures
// of its recipes ("Real-data fixtures" in spec/calibration.md). It calls no model and reads only a
// pinned revision. This module downloads the pinned files into a cache outside the repository, ranks
// and selects the cases, and writes the fixtures, the manifest and the notice, so that all
// converters follow the same rules and the same input gives the same bytes.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Metadata } from '@trialkit/core';
import { canonicalJson, describeValue, errorMessage } from '@trialkit/core/util';
import {
  checkFixture,
  type RecipeCase,
  type RecipeFixture,
  recipeOf,
  type Split,
} from '../recipes.ts';

/** The seed of every selection: one value, so that a rebuild never depends on a choice. */
export const SEED = 'trialkit-calibration-1';

/** The most UTF-8 bytes of the evidence of one case: 8,000 tokens at 4 bytes each. */
export const MAX_EVIDENCE_BYTES = 32_000;

/** True when the texts of one case, together, are within `MAX_EVIDENCE_BYTES`. */
export function evidenceFits(texts: readonly string[]): boolean {
  const encoder = new TextEncoder();
  return (
    texts.reduce((bytes, text) => bytes + encoder.encode(text).byteLength, 0) <= MAX_EVIDENCE_BYTES
  );
}

const SPLITS: readonly Split[] = ['development', 'holdout'];
const HEX_40 = /^[0-9a-f]{40}$/;
const HEX_64 = /^[0-9a-f]{64}$/;
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;
const HOSTNAME = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
const RELEASE = /^[\w.-]+$/;
/** The licenses that allow a committed sample: permissive and covering the text. */
const REDISTRIBUTABLE = /^(?:MIT|Apache-2\.0|CC0-1\.0|CC-BY-[1-4]\.0|CC-BY-SA-[1-4]\.0)$/;

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
/** Committed samples, committed manifests, and the rebuilt data that Git ignores. */
const SAMPLES = here('./samples/');
const MANIFESTS = here('./manifests/');
const RESULTS = here('../../../eval-results/real/');

const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');

// --- Datasets ----------------------------------------------------------------------------------

/** A dataset at a pinned revision: where to read it, and under which license. */
export interface Dataset {
  /** Lowercase letters, digits and `-`: the folder, the manifest and `metadata.dataset`. */
  readonly id: string;
  /** The name that people use, for the notice. */
  readonly name: string;
  /** `huggingface` and `github` have commits. `web` is a page with no history, such as TREC's files. */
  readonly host: 'huggingface' | 'github' | 'web';
  /** `owner/name`. For `web`, the host name, such as `trec.nist.gov`. */
  readonly repo: string;
  /** A full commit hash: 40 lowercase hexadecimal characters. For `web`, a release label. */
  readonly revision: string;
  /** The SPDX id of the license that covers the text. Any other text keeps the set manifest-only. */
  readonly license: string;
  /** Where the license says so: a page that a person can open. */
  readonly licenseUrl: string;
  /** The credit line, for the notice and for `metadata.attribution`. */
  readonly attribution: string;
}

/** True when the license allows a committed sample (see "Conversion" in the spec). */
export const allowsSample = ({ license }: Dataset): boolean => REDISTRIBUTABLE.test(license);

function checkDataset(dataset: Dataset): void {
  const bad = (field: string, rule: string, value: unknown): never => {
    throw new TypeError(`dataset.${field} must be ${rule}, got ${describeValue(value)}`);
  };
  const filled = (field: keyof Dataset) => {
    const value: unknown = dataset[field];
    if (typeof value !== 'string' || value.trim() === '') bad(field, 'a nonblank string', value);
  };
  if (!NAME.test(dataset.id)) bad('id', 'lowercase words joined by "-"', dataset.id);
  for (const field of ['name', 'license', 'attribution'] as const) filled(field);
  if (dataset.host !== 'huggingface' && dataset.host !== 'github' && dataset.host !== 'web') {
    bad('host', '"huggingface", "github" or "web"', dataset.host);
  }
  if (dataset.host === 'web') {
    if (!HOSTNAME.test(dataset.repo)) bad('repo', 'a host name', dataset.repo);
    if (!RELEASE.test(dataset.revision)) {
      bad('revision', 'a release label of letters, digits, ".", "_" and "-"', dataset.revision);
    }
  } else {
    if (!REPOSITORY.test(dataset.repo)) bad('repo', '"owner/name"', dataset.repo);
    if (!HEX_40.test(dataset.revision)) {
      bad('revision', 'a full commit hash of 40 hexadecimal characters', dataset.revision);
    }
  }
  if (!/^https:\/\/\S+$/.test(dataset.licenseUrl))
    bad('licenseUrl', 'an https URL', dataset.licenseUrl);
}

// --- Downloads ---------------------------------------------------------------------------------

/** A file of a pinned source, in the cache. */
export interface Downloaded {
  /** The path in the source repository. */
  readonly path: string;
  /** The file in the cache. It never goes into a committed file. */
  readonly file: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface DownloadOptions {
  /** The folder of the cache, outside the repository. */
  cache: string;
  /** The SHA-256 that the converter pins for the file: a different file stops the run. */
  sha256?: string | undefined;
  /** Replaces `fetch`, for tests. */
  fetch?: typeof fetch | undefined;
}

/** The URL of a file at the pinned revision: the same bytes whenever it is read. */
export function sourceUrl({ host, repo, revision }: Dataset, path: string): string {
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  if (host === 'web') return `https://${repo}/${encoded}`;
  return host === 'huggingface'
    ? `https://huggingface.co/datasets/${repo}/resolve/${revision}/${encoded}`
    : `https://raw.githubusercontent.com/${repo}/${revision}/${encoded}`;
}

function checkRelativePath(path: string): void {
  const segments = path.split('/');
  const clean =
    path !== '' &&
    !path.includes('\\') &&
    segments.every((s) => s !== '' && s !== '.' && s !== '..');
  if (!clean) {
    throw new TypeError(`download: path must be a relative file path, got ${describeValue(path)}`);
  }
}

/**
 * Finds a file of a pinned source in the cache, or downloads it there. The cache holds the files by
 * host, repository and revision, so a file never changes under its name. Throws when the SHA-256 is
 * not the pinned one, and keeps a downloaded file out of the cache in that case.
 */
export async function download(
  dataset: Dataset,
  path: string,
  options: DownloadOptions,
): Promise<Downloaded> {
  checkDataset(dataset);
  checkRelativePath(path);
  const { cache, sha256: pinned } = options;
  if (pinned !== undefined && !HEX_64.test(pinned)) {
    throw new TypeError(
      `download: sha256 must be 64 lowercase hexadecimal characters, got ${describeValue(pinned)}`,
    );
  }
  const folder = join(cache, dataset.host, dataset.repo.replace('/', '__'), dataset.revision);
  const file = join(folder, ...path.split('/'));
  const cached = existsSync(file);
  const bytes = cached ? await readFile(file) : await fetchBytes(dataset, path, options.fetch);
  const digest = sha256(bytes);
  if (pinned !== undefined && digest !== pinned) {
    throw new Error(
      `download: ${path} of ${dataset.repo} at ${dataset.revision} has SHA-256 ${digest}, not the pinned ${pinned}${cached ? ` (delete ${file})` : ''}`,
    );
  }
  if (!cached) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(`${file}.part`, bytes);
    await rename(`${file}.part`, file);
  }
  return { path, file, sha256: digest, bytes: bytes.length };
}

async function fetchBytes(
  dataset: Dataset,
  path: string,
  fetcher: typeof fetch = fetch,
): Promise<Uint8Array> {
  const url = sourceUrl(dataset, path);
  const response = await fetcher(url, { headers: { 'user-agent': 'trialkit-calibration' } });
  if (!response.ok) throw new Error(`download: ${url} answered ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

export interface ParquetOptions {
  /** Reads only these columns, which saves memory on a wide table. Default: all. */
  columns?: readonly string[] | undefined;
  /** The program that runs the reader, for tests. Default: `uv` with a pinned `pyarrow`. */
  command?: readonly string[] | undefined;
}

const PARQUET_COMMAND = ['uv', 'run', '--no-project', '--with', 'pyarrow==26.0.1', 'python'];

/** One JSON object per line on stdout, so that a big table never becomes one big string. */
const PARQUET_SCRIPT = `
import json, sys
import pyarrow.parquet as pq

def refuse(value):
    raise TypeError("cannot write " + type(value).__name__ + " as JSON")

columns = sys.argv[2:] or None
out = sys.stdout.buffer
for batch in pq.ParquetFile(sys.argv[1]).iter_batches(columns=columns):
    for row in batch.to_pylist():
        out.write(json.dumps(row, ensure_ascii=False, allow_nan=False, default=refuse).encode("utf-8"))
        out.write(b"\\n")
`;

/**
 * Reads the rows of a Parquet file, which no dependency of this repository can do, with `pyarrow`
 * in a throwaway environment of `uv`. Values are JSON: lists, objects, strings, numbers and null.
 * A value that JSON cannot hold (bytes, a date, NaN) stops the read.
 */
export async function readParquet(
  file: string,
  options: ParquetOptions = {},
): Promise<Record<string, unknown>[]> {
  if (!existsSync(file)) throw new Error(`readParquet: no file ${describeValue(file)}`);
  const [program, ...leading] = options.command ?? PARQUET_COMMAND;
  if (program === undefined) throw new TypeError('readParquet: command is empty');
  const path = resolve(file);
  const {
    promise,
    resolve: done,
    reject: fail,
  } = Promise.withResolvers<Record<string, unknown>[]>();
  const rows: Record<string, unknown>[] = [];
  const decoder = new TextDecoder();
  let pending = '';
  let stderr = '';
  let failed = false;
  const child = spawn(
    program,
    [...leading, '-c', PARQUET_SCRIPT, path, ...(options.columns ?? [])],
    {
      cwd: dirname(path),
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const stop = (error: Error) => {
    if (failed) return;
    failed = true;
    child.kill();
    fail(error);
  };
  const parse = (text: string) => {
    try {
      rows.push(JSON.parse(text) as Record<string, unknown>);
    } catch (error) {
      stop(
        new Error(`readParquet: row ${rows.length + 1} of ${path} is no JSON`, { cause: error }),
      );
    }
  };
  child.stdout.on('data', (chunk: Buffer) => {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) parse(line);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = `${stderr}${chunk.toString('utf8')}`.slice(-2000);
  });
  child.on('error', (error: NodeJS.ErrnoException) => {
    const hint = error.code === 'ENOENT' ? `: ${program} is not on the PATH` : '';
    stop(new Error(`readParquet: cannot run ${program}${hint}`, { cause: error }));
  });
  child.on('close', (code) => {
    if (failed) return;
    if (code !== 0) {
      stop(new Error(`readParquet: ${program} exited with ${code} for ${path}: ${stderr.trim()}`));
      return;
    }
    pending += decoder.decode();
    if (pending !== '') parse(pending);
    if (!failed) done(rows);
  });
  return promise;
}

// --- Selection ---------------------------------------------------------------------------------

/** What a ranking and a selection depend on, besides the items. */
export interface Selection {
  readonly dataset: string;
  readonly recipe: string;
  readonly seed: string;
}

/** The rank of an item: the SHA-256 of `dataset|recipe|seed|id` as lowercase hexadecimal. */
export function rankOf({ dataset, recipe, seed }: Selection, id: string): string {
  return sha256(`${dataset}|${recipe}|${seed}|${id}`);
}

/** An item that a converter may select. `value` is whatever the converter converts later. */
export interface Candidate<T = unknown> {
  readonly id: string;
  /** What the item came from. Items of one group go to one split. */
  readonly group: string;
  /** The human label of the recipe: a boolean for a verdict, else a label of the list. */
  readonly label: boolean | string;
  /** Set only where the source fixes the split: `train` is `development`, `test` is `holdout`. */
  readonly split?: Split | undefined;
  readonly value: T;
}

export interface SelectionRules {
  /** The labels to select, as the fixture holds them. A candidate with another label is dropped. */
  readonly labels: readonly (boolean | string)[];
  /** The items of each label in each split: one number for all labels, or a count for each label. */
  readonly perLabel: Readonly<Record<Split, number | Readonly<Record<string, number>>>>;
  /** At most this many items of one group, or of one group and label. Default: no limit. */
  readonly capPerGroup?: number | undefined;
  readonly capBy?: 'group' | 'groupAndLabel' | undefined;
}

export type Selected<T> = Record<Split, Candidate<T>[]>;

type Counts = Map<string, number>;

function checkSelection({ dataset, recipe, seed }: Selection): void {
  const rule = 'lowercase words joined by "-"';
  if (!NAME.test(dataset))
    throw new TypeError(`selection.dataset must be ${rule}, got ${describeValue(dataset)}`);
  if (!NAME.test(recipe))
    throw new TypeError(`selection.recipe must be ${rule}, got ${describeValue(recipe)}`);
  if (!/^[\w.-]+$/.test(seed)) {
    throw new TypeError(
      `selection.seed must be letters, digits, "_", "." and "-", got ${describeValue(seed)}`,
    );
  }
}

/** The count that a split wants of each label, by the text of the label. */
function targetsOf(rules: SelectionRules): Record<Split, Counts> {
  const { labels, perLabel } = rules;
  if (labels.length === 0) throw new TypeError('rules.labels must not be empty');
  const targets = { development: new Map<string, number>(), holdout: new Map<string, number>() };
  for (const split of SPLITS) {
    const wanted = perLabel[split];
    for (const label of labels) {
      const count = typeof wanted === 'number' ? wanted : wanted[String(label)];
      if (!(typeof count === 'number' && Number.isInteger(count) && count >= 0)) {
        throw new RangeError(
          `rules.perLabel.${split} must give an integer of at least 0 for ${describeValue(label)}, got ${describeValue(count)}`,
        );
      }
      targets[split].set(String(label), count);
    }
    if ([...targets[split].values()].every((count) => count === 0)) {
      throw new RangeError(`rules.perLabel.${split} asks for no item`);
    }
  }
  return targets;
}

function checkCap({ capPerGroup }: SelectionRules): void {
  if (capPerGroup !== undefined && !(Number.isInteger(capPerGroup) && capPerGroup >= 1)) {
    throw new RangeError(
      `rules.capPerGroup must be an integer of at least 1, got ${describeValue(capPerGroup)}`,
    );
  }
}

/** The candidates with a wanted label, smallest rank first. */
function rankedCandidates<T>(
  selection: Selection,
  candidates: readonly Candidate<T>[],
  labels: readonly (boolean | string)[],
): Candidate<T>[] {
  const seen = new Set<string>();
  for (const { id, group } of candidates) {
    if (typeof id !== 'string' || id === '')
      throw new TypeError(`select: id must be a nonblank string, got ${describeValue(id)}`);
    if (typeof group !== 'string' || group === '') {
      throw new TypeError(
        `select: the group of ${id} must be a nonblank string, got ${describeValue(group)}`,
      );
    }
    if (seen.has(id)) throw new TypeError(`select: the id ${describeValue(id)} is used twice`);
    seen.add(id);
  }
  const ranks = new Map(candidates.map((item) => [item.id, rankOf(selection, item.id)]));
  const rank = (item: Candidate<T>) => ranks.get(item.id) ?? '';
  return candidates
    .filter(({ label }) => labels.includes(label))
    .sort((a, b) => (rank(a) < rank(b) ? -1 : 1));
}

function capped<T>(ranked: readonly Candidate<T>[], rules: SelectionRules): Candidate<T>[] {
  const { capPerGroup, capBy = 'group' } = rules;
  if (capPerGroup === undefined) return [...ranked];
  const kept = new Map<string, number>();
  return ranked.filter(({ group, label }) => {
    const key = capBy === 'groupAndLabel' ? `${group}\u0000${String(label)}` : group;
    const count = kept.get(key) ?? 0;
    kept.set(key, count + 1);
    return count < capPerGroup;
  });
}

function countsByLabel<T>(items: readonly Candidate<T>[]): Counts {
  const counts: Counts = new Map();
  for (const { label } of items) counts.set(String(label), (counts.get(String(label)) ?? 0) + 1);
  return counts;
}

/** How many items a group would add to a split: each label counted up to what the split needs. */
function gainOf(need: Counts, group: Counts): number {
  let gain = 0;
  for (const [label, count] of group) gain += Math.min(count, need.get(label) ?? 0);
  return gain;
}

function consume(need: Counts, group: Counts): void {
  for (const [label, count] of group) {
    need.set(label, Math.max(0, (need.get(label) ?? 0) - count));
  }
}

/** The split of a group that the source fixes, or undefined. All its items must agree. */
function fixedSplit<T>(group: string, items: readonly Candidate<T>[]): Split | undefined {
  const splits = new Set(items.map((item) => item.split).filter((s) => s !== undefined));
  if (splits.size > 1) {
    throw new RangeError(`select: the group ${describeValue(group)} has items of both splits`);
  }
  return [...splits][0];
}

/**
 * The split of each group, by the rule of "Conversion" in the spec. A group that the source fixes
 * goes there. The other groups, in rank order, go to the split where they add the most items,
 * each label counted up to what the split still needs; a group that adds nothing is left out.
 * `targets` holds, for each split, the count that it wants of each label (by `String(label)`).
 */
export function splitGroups<T>(
  selection: Selection,
  items: readonly Candidate<T>[],
  targets: Record<Split, Counts>,
): Map<string, Split> {
  const groups = new Map<string, Candidate<T>[]>();
  for (const item of items) groups.set(item.group, [...(groups.get(item.group) ?? []), item]);
  const order = [...groups.keys()].sort((a, b) =>
    rankOf(selection, a) < rankOf(selection, b) ? -1 : 1,
  );
  const need: Record<Split, Counts> = {
    development: new Map(targets.development),
    holdout: new Map(targets.holdout),
  };
  const assigned = new Map<string, Split>();
  const counted = (group: string) => countsByLabel(groups.get(group) ?? []);
  for (const group of order) {
    const fixed = fixedSplit(group, groups.get(group) ?? []);
    if (fixed === undefined) continue;
    assigned.set(group, fixed);
    consume(need[fixed], counted(group));
  }
  for (const group of order.filter((name) => !assigned.has(name))) {
    const counts = counted(group);
    const gain = {
      development: gainOf(need.development, counts),
      holdout: gainOf(need.holdout, counts),
    };
    if (gain.development === 0 && gain.holdout === 0) continue;
    const split = pickSplit(gain, need);
    assigned.set(group, split);
    consume(need[split], counts);
  }
  return assigned;
}

/** The split with the larger gain; on a tie, the one that needs more; on a tie, the holdout. */
function pickSplit(gain: Record<Split, number>, need: Record<Split, Counts>): Split {
  if (gain.development !== gain.holdout) {
    return gain.development > gain.holdout ? 'development' : 'holdout';
  }
  const needed = (split: Split) => [...need[split].values()].reduce((sum, count) => sum + count, 0);
  return needed('development') > needed('holdout') ? 'development' : 'holdout';
}

/**
 * Selects the cases of one recipe: ranks the candidates, caps them by group, gives each group to a
 * split, and takes the first items of each label by rank. The result does not depend on the order of
 * `candidates`. Throws when a split cannot fill a count.
 */
export function selectCases<T>(
  selection: Selection,
  candidates: readonly Candidate<T>[],
  rules: SelectionRules,
): Selected<T> {
  checkSelection(selection);
  checkCap(rules);
  const targets = targetsOf(rules);
  const kept = capped(rankedCandidates(selection, candidates, rules.labels), rules);
  const assigned = splitGroups(selection, kept, targets);
  const result: Selected<T> = { development: [], holdout: [] };
  for (const split of SPLITS) {
    const pool = kept.filter(({ group }) => assigned.get(group) === split);
    for (const label of rules.labels) {
      const wanted = targets[split].get(String(label)) ?? 0;
      const taken = pool.filter((item) => item.label === label).slice(0, wanted);
      if (taken.length < wanted) {
        throw new RangeError(
          `select: ${split} needs ${wanted} ${describeValue(label)} items of ${selection.recipe} and has ${taken.length}`,
        );
      }
      result[split].push(...taken);
    }
    const order = new Map(kept.map((item, index) => [item.id, index]));
    result[split].sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  }
  return result;
}

/** The provenance that every case of a real fixture carries in `evalCase.metadata`. */
export function provenance(
  dataset: Dataset,
  fields: { group: string; mapping: string } & Metadata,
): Metadata {
  checkDataset(dataset);
  return {
    dataset: dataset.id,
    revision: dataset.revision,
    license: dataset.license,
    attribution: dataset.attribution,
    ...fields,
  };
}

// --- Fixtures, manifest and notice -------------------------------------------------------------

/** The fixture of one recipe that a converter makes. */
export interface FixtureSpec {
  /** The id of the recipe. The file is `<recipe>.v<version>.json`, with the version of its template. */
  readonly recipe: string;
  readonly rubric: string;
  /** `<name>@<version>` of the conversion rule, as in `metadata.mapping` of each case. */
  readonly mapping: string;
  /** The filters, caps and counts of the selection, for the manifest. Any JSON value. */
  readonly rules: unknown;
  readonly cases: readonly RecipeCase[];
}

/** What a converter hands `convert`. */
export interface Converter {
  /** The folder, the manifest and the notice: the id of its dataset, for a converter of one. */
  readonly name: string;
  readonly datasets: readonly Dataset[];
  build(context: BuildContext): Promise<FixtureSpec[]>;
}

export interface BuildContext {
  /** The folder of the cache, outside the repository: where a converter finds files that it made. */
  readonly cache: string;
  /** Downloads a file of the dataset into the cache, and checks the SHA-256 that the converter pins. */
  download(dataset: Dataset, path: string, sha256: string): Promise<Downloaded>;
}

export interface ConvertOptions {
  /** The folder of the cache, outside the repository. */
  cache: string;
  /** Rebuild and compare with the committed manifest and samples, and write nothing. */
  check?: boolean | undefined;
  /** Replace a committed manifest that differs. */
  rewriteManifest?: boolean | undefined;
  /** Replace the folder of committed samples, the manifests and the rebuilt data, for tests. */
  samples?: string | undefined;
  manifests?: string | undefined;
  results?: string | undefined;
  fetch?: typeof fetch | undefined;
}

export interface Converted {
  readonly name: string;
  readonly sample: 'committed' | 'manifest-only';
  /** The folder of the fixtures and the notice. */
  readonly folder: string;
  readonly manifestFile: string;
  readonly fixtures: readonly {
    readonly recipe: string;
    readonly file: string;
    readonly sha256: string;
    readonly counts: Record<Split, Record<string, number>>;
  }[];
}

/** JSON as the files of this folder hold it: two spaces, LF, and one final newline. */
export const fileText = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/** Each string below `value` by its path, hashed. A text with a lone surrogate is no UTF-8. */
function collectTexts(value: unknown, path: string, into: Map<string, string>): void {
  if (typeof value === 'string') {
    if (!value.isWellFormed()) throw new TypeError(`a text with a lone surrogate at ${path}`);
    into.set(path, sha256(value));
  } else if (Array.isArray(value)) {
    for (const [index, member] of value.entries()) collectTexts(member, `${path}.${index}`, into);
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, member] of Object.entries(value)) collectTexts(member, `${path}.${key}`, into);
  }
}

/** Each text of a case by its path, hashed: the manifest has these, never the text. */
export function textFields(item: RecipeCase): Record<string, string> {
  const fields = new Map<string, string>();
  try {
    collectTexts(item.evalCase.input, 'input', fields);
    collectTexts(item.evalCase.expected, 'expected', fields);
    collectTexts(item.output, 'output', fields);
    collectTexts(item.spans, 'spans', fields);
    collectTexts(item.rationale, 'rationale', fields);
  } catch (error) {
    throw new TypeError(`convert: ${item.evalCase.id}: ${errorMessage(error)}`, { cause: error });
  }
  return Object.fromEntries(fields);
}

/** A case with its keys in one order, so that the bytes do not depend on how a converter built it. */
function normalized(item: RecipeCase): RecipeCase {
  const { id, input, expected, tags, metadata } = item.evalCase;
  return {
    evalCase: {
      id,
      input,
      ...(expected !== undefined && { expected }),
      ...(tags !== undefined && { tags }),
      ...(metadata !== undefined && { metadata }),
    },
    output: item.output,
    ...(item.spans !== undefined && { spans: item.spans }),
    label: item.label,
    rationale: item.rationale,
    split: item.split,
  };
}

function checkProvenance(converter: Converter, spec: FixtureSpec, item: RecipeCase): void {
  const where = `convert: ${spec.recipe} case ${item.evalCase.id}`;
  const dataset = converter.datasets.find(({ id }) => id === item.evalCase.metadata?.['dataset']);
  if (dataset === undefined) {
    throw new TypeError(`${where} names no dataset of ${converter.name} in metadata.dataset`);
  }
  const expected = provenance(dataset, { group: '', mapping: spec.mapping });
  for (const key of ['revision', 'license', 'attribution', 'mapping'] as const) {
    if (item.evalCase.metadata?.[key] !== expected[key]) {
      throw new TypeError(
        `${where} has metadata.${key} ${describeValue(item.evalCase.metadata?.[key])}, not ${describeValue(expected[key])}`,
      );
    }
  }
}

/** A fixture ready to write: the object, the bytes of its file and their hash. */
export interface BuiltFixture {
  readonly spec: FixtureSpec;
  readonly fixture: RecipeFixture;
  /** `<id>.v<version>.json`. */
  readonly name: string;
  /** The `version` of the template of the recipe. */
  readonly version: string;
  readonly text: string;
  readonly sha256: string;
}

/**
 * Checks the cases of a spec (provenance of each, then the check of the commands) and makes the
 * bytes of the fixture file: the development cases, then the holdout cases, each in the order given.
 */
export async function buildFixture(converter: Converter, spec: FixtureSpec): Promise<BuiltFixture> {
  const recipe = recipeOf(spec.recipe);
  if (typeof spec.rubric !== 'string' || spec.rubric.trim() === '') {
    throw new TypeError(`convert: ${spec.recipe} needs a nonblank rubric`);
  }
  try {
    canonicalJson(spec.rules);
  } catch (error) {
    throw new TypeError(`convert: ${spec.recipe} rules must be JSON: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  for (const item of spec.cases) checkProvenance(converter, spec, item);
  const cases = SPLITS.flatMap((split) =>
    spec.cases.filter((item) => item.split === split).map(normalized),
  );
  if (cases.length !== spec.cases.length) {
    throw new TypeError(
      `convert: ${spec.recipe} has a case whose split is not development or holdout`,
    );
  }
  const fixture: RecipeFixture = { id: recipe.id, rubric: spec.rubric, real: true, cases };
  await checkFixture(fixture);
  const text = fileText(fixture);
  return {
    spec,
    fixture,
    name: `${recipe.id}.v${recipe.template.version}.json`,
    version: recipe.template.version,
    text,
    sha256: sha256(text),
  };
}

function countsOf({ fixture }: BuiltFixture): Record<Split, Record<string, number>> {
  const counts: Record<Split, Record<string, number>> = { development: {}, holdout: {} };
  for (const { split, label } of fixture.cases) {
    counts[split][String(label)] = (counts[split][String(label)] ?? 0) + 1;
  }
  return counts;
}

export function buildManifest(
  converter: Converter,
  sample: Converted['sample'],
  files: ReadonlyMap<string, readonly Downloaded[]>,
  built: readonly BuiltFixture[],
): unknown {
  return {
    name: converter.name,
    seed: SEED,
    sample,
    datasets: converter.datasets.map((dataset) => ({
      id: dataset.id,
      name: dataset.name,
      host: dataset.host,
      repo: dataset.repo,
      revision: dataset.revision,
      license: dataset.license,
      licenseUrl: dataset.licenseUrl,
      attribution: dataset.attribution,
      files: [...(files.get(dataset.id) ?? [])]
        .sort((a, b) => (a.path < b.path ? -1 : 1))
        .map(({ path, sha256: digest, bytes }) => ({ path, sha256: digest, bytes })),
    })),
    fixtures: built.map((entry) => ({
      recipe: entry.spec.recipe,
      version: entry.version,
      mapping: entry.spec.mapping,
      rubricSha256: sha256(entry.spec.rubric),
      fixtureSha256: entry.sha256,
      rules: entry.spec.rules,
      cases: entry.fixture.cases.map((item) => ({
        id: item.evalCase.id,
        split: item.split,
        group: item.evalCase.metadata?.['group'] ?? '',
        label: item.label,
        fields: textFields(item),
      })),
    })),
  };
}

/** The notice of a folder of fixtures: who made the texts, and under which license. */
export function noticeText(converter: Converter): string {
  const lines = [
    'NOTICE',
    '',
    'These fixtures were converted from public datasets for the metric recipe calibration of trialkit',
    '(examples/metric-recipes). The texts belong to their authors and keep the licenses below.',
  ];
  for (const dataset of converter.datasets) {
    const { host, repo, revision } = dataset;
    const pages = {
      huggingface: `https://huggingface.co/datasets/${repo}/tree/${revision}`,
      github: `https://github.com/${repo}/tree/${revision}`,
      web: `https://${repo}/`,
    };
    lines.push(
      '',
      `${dataset.name} (${dataset.id})`,
      `  Source: ${pages[host]}`,
      `  Revision: ${revision}`,
      `  License: ${dataset.license} (${dataset.licenseUrl})`,
      `  Credit: ${dataset.attribution}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

/** The path of the first difference between two JSON values, or undefined when they are equal. */
export function firstDifference(left: unknown, right: unknown, path = '$'): string | undefined {
  if (Array.isArray(left) && Array.isArray(right)) {
    const length = Math.max(left.length, right.length);
    for (let index = 0; index < length; index += 1) {
      const found = firstDifference(left[index], right[index], `${path}[${index}]`);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (isObject(left) && isObject(right)) {
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
      const found = firstDifference(left[key], right[key], `${path}.${key}`);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  return Object.is(left, right) ? undefined : path;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function checkConverter(converter: Converter): void {
  if (!NAME.test(converter.name)) {
    throw new TypeError(
      `converter.name must be lowercase words joined by "-", got ${describeValue(converter.name)}`,
    );
  }
  if (converter.datasets.length === 0) throw new TypeError('converter.datasets must not be empty');
  const ids = new Set<string>();
  for (const dataset of converter.datasets) {
    checkDataset(dataset);
    if (ids.has(dataset.id))
      throw new TypeError(`converter.datasets has the id ${describeValue(dataset.id)} twice`);
    ids.add(dataset.id);
  }
}

async function readIfExists(file: string): Promise<string | undefined> {
  return existsSync(file) ? readFile(file, 'utf8') : undefined;
}

/** What a rebuild must reproduce: each committed file, byte for byte. Returns the first problem. */
async function comparisons(
  files: readonly { file: string; text: string }[],
  folder: string,
  committed: boolean,
): Promise<string | undefined> {
  for (const { file, text } of files) {
    const found = await readIfExists(file);
    if (found === undefined) return `${file} is missing`;
    if (found !== text)
      return `${file} differs from the rebuilt bytes (SHA-256 ${sha256(found)} and ${sha256(text)})`;
  }
  if (!committed) return undefined;
  const names = new Set(files.map(({ file }) => file));
  const stale = (await readdir(folder))
    .map((name) => join(folder, name))
    .filter((file) => !names.has(file));
  return stale.length > 0 ? `${stale[0]} is committed and the rebuild does not make it` : undefined;
}

/**
 * Builds the fixtures of a converter, checks them with the check of the commands, and writes them
 * with the manifest and the notice. With `check` it writes nothing and compares the rebuilt bytes
 * with the committed manifest and samples.
 */
export async function convert(converter: Converter, options: ConvertOptions): Promise<Converted> {
  checkConverter(converter);
  const files = new Map<string, Downloaded[]>();
  const context: BuildContext = {
    cache: options.cache,
    async download(dataset, path, pinned) {
      if (!converter.datasets.some((known) => known.id === dataset.id)) {
        throw new TypeError(
          `download: ${describeValue(dataset.id)} is no dataset of ${converter.name}`,
        );
      }
      const found = await download(dataset, path, {
        cache: options.cache,
        sha256: pinned,
        fetch: options.fetch,
      });
      files.set(dataset.id, [
        ...(files.get(dataset.id) ?? []).filter((file) => file.path !== path),
        found,
      ]);
      return found;
    },
  };
  const specs = await converter.build(context);
  const seen = new Set<string>();
  for (const { recipe } of specs) {
    if (seen.has(recipe))
      throw new TypeError(`convert: the recipe ${describeValue(recipe)} has two fixtures`);
    seen.add(recipe);
  }
  const built = await Promise.all(
    [...specs]
      .sort((a, b) => (a.recipe < b.recipe ? -1 : 1))
      .map((spec) => buildFixture(converter, spec)),
  );
  if (built.length === 0) throw new TypeError(`convert: ${converter.name} made no fixture`);
  const sample = converter.datasets.every(allowsSample) ? 'committed' : 'manifest-only';
  const folder = join(
    sample === 'committed' ? (options.samples ?? SAMPLES) : (options.results ?? RESULTS),
    converter.name,
  );
  const manifestFile = join(options.manifests ?? MANIFESTS, `${converter.name}.json`);
  const manifest = buildManifest(converter, sample, files, built);
  const manifestBytes = fileText(manifest);
  const outputs = [
    ...built.map(({ name, text }) => ({ file: join(folder, name), text })),
    { file: join(folder, 'NOTICE'), text: noticeText(converter) },
  ];
  if (options.check) {
    await verify(manifest, manifestFile, manifestBytes, outputs, folder, sample === 'committed');
  } else {
    await write(
      manifest,
      manifestFile,
      manifestBytes,
      outputs,
      folder,
      options.rewriteManifest === true,
    );
  }
  return {
    name: converter.name,
    sample,
    folder,
    manifestFile,
    fixtures: built.map((entry) => ({
      recipe: entry.spec.recipe,
      file: join(folder, entry.name),
      sha256: entry.sha256,
      counts: countsOf(entry),
    })),
  };
}

async function verify(
  manifest: unknown,
  manifestFile: string,
  manifestBytes: string,
  outputs: readonly { file: string; text: string }[],
  folder: string,
  committed: boolean,
): Promise<void> {
  const problem = await comparisons(
    [{ file: manifestFile, text: manifestBytes }, ...(committed ? outputs : [])],
    folder,
    committed,
  );
  if (problem === undefined) return;
  const found = await readIfExists(manifestFile);
  const where =
    found === undefined
      ? ''
      : ` (first difference: ${firstDifference(JSON.parse(found), manifest)})`;
  throw new Error(`convert --check: ${problem}${where}`);
}

async function write(
  manifest: unknown,
  manifestFile: string,
  manifestBytes: string,
  outputs: readonly { file: string; text: string }[],
  folder: string,
  rewrite: boolean,
): Promise<void> {
  const found = await readIfExists(manifestFile);
  if (found !== undefined && found !== manifestBytes && !rewrite) {
    throw new Error(
      `convert: the manifest ${manifestFile} differs from the rebuilt one (first difference: ${firstDifference(JSON.parse(found), manifest)}); run with --rewrite-manifest to replace it`,
    );
  }
  await mkdir(dirname(manifestFile), { recursive: true });
  await mkdir(folder, { recursive: true });
  const names = new Set(outputs.map(({ file }) => file));
  for (const name of await readdir(folder)) {
    const file = join(folder, name);
    if (/\.v\d+\.json$/.test(name) && !names.has(file)) await rm(file);
  }
  await writeFile(manifestFile, manifestBytes);
  for (const { file, text } of outputs) await writeFile(file, text);
}

// --- The command line of a converter -----------------------------------------------------------

/** The options of a converter command: `--cache DIR`, `--check` and `--rewrite-manifest`. */
export function converterOptions(argv: readonly string[]): ConvertOptions {
  let cache = join(homedir(), '.cache', 'trialkit-calibration');
  let check = false;
  let rewriteManifest = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? '';
    if (argument === '--check') {
      check = true;
    } else if (argument === '--rewrite-manifest') {
      rewriteManifest = true;
    } else if (argument === '--cache') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--'))
        throw new TypeError('--cache needs a value');
      cache = resolve(value);
      index += 1;
    } else {
      throw new TypeError(`Unknown option ${describeValue(argument)}`);
    }
  }
  if (check && rewriteManifest) {
    throw new TypeError('--check writes nothing, so it cannot rewrite the manifest');
  }
  return { cache, check, rewriteManifest };
}

/** True when `metaUrl` is the file that `node` started. A converter runs its command only then. */
export const isMainModule = (metaUrl: string): boolean =>
  process.argv[1] !== undefined && metaUrl === pathToFileURL(resolve(process.argv[1])).href;

/** The `main` of a converter: parse the options, convert, and print what was made. */
export async function runConverter(converter: Converter, argv: readonly string[]): Promise<void> {
  const done = await convert(converter, converterOptions(argv));
  for (const { recipe, counts } of done.fixtures) {
    const show = (split: Split) =>
      Object.entries(counts[split])
        .map(([label, count]) => `${count} ${label}`)
        .join(' / ');
    process.stdout.write(
      `${recipe}: development ${show('development')}; holdout ${show('holdout')}\n`,
    );
  }
  const verb = argv.includes('--check') ? 'Checked' : 'Wrote';
  process.stdout.write(
    `${verb} ${done.sample} fixtures in ${done.folder} and the manifest ${done.manifestFile}\n`,
  );
}
