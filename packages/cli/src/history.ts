import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { type CaseOutcome, wilson } from '@trialkit/core';
import {
  type DecodedEvent,
  decodeEvent,
  InvalidEvent,
  type StartedEvent,
  type TrialEvent,
} from './decode.js';
import type { CaseRecord, History, HistoryRun, RateEstimate } from './types.js';
import { compareNames } from './util.js';

/** Per file, the invalid lines that get their own warning; one more warning counts the rest. */
const MAX_LINE_WARNINGS = 3;

interface RunBuilder {
  started: StartedEvent | undefined;
  completed: boolean;
  events: number;
  cases: CaseRecord[];
  trials: number;
  durationMs: number;
  tokens: { input: number; output: number } | null;
  scores: Map<string, number[]>;
}

interface Line {
  text: string;
  number: number;
  last: boolean;
}

/**
 * Reads the runs from JSON Lines files: each path that is a file, and the `.jsonl` files under
 * each directory, recursively. It groups the events by run id. Invalid lines and files are skipped
 * with a warning. A run that is in two files (a copy) is read from the first file only.
 * A path that does not exist throws.
 */
export async function readHistory(paths: readonly string[]): Promise<History> {
  const warnings: string[] = [];
  const runs = new Map<string, HistoryRun>();
  for (const file of await findFiles(paths)) {
    for (const run of await readRuns(file, warnings)) {
      const first = runs.get(run.runId);
      if (first) warnings.push(`${file}: run ${run.runId} is also in ${first.file}; skipped`);
      else runs.set(run.runId, run);
    }
  }
  return { runs: [...runs.values()], warnings };
}

async function findFiles(paths: readonly string[]): Promise<string[]> {
  const files = new Map<string, string>();
  for (const path of paths) {
    for (const file of await filesAt(path)) {
      if (!files.has(resolve(file))) files.set(resolve(file), file);
    }
  }
  return [...files.values()].sort(compareNames);
}

async function filesAt(path: string): Promise<string[]> {
  if ((await stat(path)).isFile()) return [path];
  const entries = await readdir(path, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
    .map((entry) => join(entry.parentPath, entry.name));
}

async function readRuns(file: string, warnings: string[]): Promise<HistoryRun[]> {
  const builders = new Map<string, RunBuilder>();
  const invalid: string[] = [];
  let contentLines = 0;
  try {
    for await (const line of lines(file)) {
      if (line.text.trim() === '') continue;
      contentLines++;
      const problem = readLine(line, builders);
      if (problem) invalid.push(`line ${line.number}: ${problem}`);
    }
  } catch (error) {
    if (!isSystemError(error)) throw error;
    warnings.push(`${file}: cannot read the file (${error.message}); skipped`);
    return [];
  }
  if (contentLines === 0) warnings.push(`${file}: the file is empty; skipped`);
  warnings.push(...lineWarnings(file, invalid));
  return [...builders].flatMap(([runId, builder]) => {
    if (builder.started) return [buildRun(builder.started, builder, file)];
    warnings.push(
      `${file}: run ${runId} has no RunStarted event; skipped ${builder.events} events`,
    );
    return [];
  });
}

/** The lines of the file, numbered from 1. `last` tells which line is the last one. */
async function* lines(file: string): AsyncGenerator<Line> {
  const reader = createInterface({
    input: createReadStream(file, 'utf8'),
    crlfDelay: Number.POSITIVE_INFINITY,
  });
  let pending: Omit<Line, 'last'> | undefined;
  let number = 0;
  for await (const text of reader) {
    if (pending) yield { ...pending, last: false };
    number++;
    // A byte order mark at the start of the file is not part of the JSON.
    pending = { text: number === 1 ? text.replace(/^\uFEFF/, '') : text, number };
  }
  if (pending) yield { ...pending, last: true };
}

/** Adds the event on the line to its run. Returns why the line is invalid, or undefined. */
function readLine({ text, last }: Line, builders: Map<string, RunBuilder>): string | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // A writer that stops in the middle of a line leaves the last line cut off.
    return last
      ? 'invalid JSON (the line is cut off, or the file is not JSON Lines)'
      : 'invalid JSON';
  }
  try {
    const event = decodeEvent(value);
    if (event) addEvent(builders, event);
    return undefined;
  } catch (error) {
    if (error instanceof InvalidEvent) return error.message;
    throw error;
  }
}

function addEvent(builders: Map<string, RunBuilder>, event: DecodedEvent): void {
  let run = builders.get(event.runId);
  if (!run) {
    run = {
      started: undefined,
      completed: false,
      events: 0,
      cases: [],
      trials: 0,
      durationMs: 0,
      tokens: null,
      scores: new Map(),
    };
    builders.set(event.runId, run);
  }
  // RunCompleted is the last event of a run, so a later event is from a second copy of the run.
  if (run.completed) throw new InvalidEvent(`an event after RunCompleted of run ${event.runId}`);
  run.events++;
  if (event.type === 'RunStarted') {
    if (run.started) throw new InvalidEvent(`a second RunStarted event for run ${event.runId}`);
    run.started = event;
  }
  if (event.type === 'CaseCompleted') run.cases.push(event.record);
  if (event.type === 'TrialCompleted') addTrial(run, event);
  if (event.type === 'RunCompleted') run.completed = true;
}

function addTrial(run: RunBuilder, { durationMs, usage, scores }: TrialEvent): void {
  run.trials++;
  run.durationMs += durationMs;
  if (usage) {
    run.tokens = {
      input: (run.tokens?.input ?? 0) + usage.input,
      output: (run.tokens?.output ?? 0) + usage.output,
    };
  }
  for (const { scorer, value } of scores) {
    const values = run.scores.get(scorer);
    if (values) values.push(value);
    else run.scores.set(scorer, [value]);
  }
}

function buildRun(started: StartedEvent, builder: RunBuilder, file: string): HistoryRun {
  const { cases } = builder;
  const outcomes = countOutcomes(cases);
  return {
    runId: started.runId,
    evalName: started.evalName,
    time: started.time,
    labels: started.labels,
    dataset: started.dataset,
    policy: started.policy,
    completed: builder.completed,
    file,
    cases,
    outcomes,
    casePassRate: estimate(outcomes.pass, outcomes.pass + outcomes.fail),
    trialPassRate: estimate(
      sum(cases, (c) => c.passes),
      sum(cases, (c) => c.passes + c.failures),
    ),
    errors: sum(cases, (c) => c.errors),
    trials: builder.trials,
    tokens: builder.tokens,
    meanTrialMs: builder.trials === 0 ? null : builder.durationMs / builder.trials,
    scores: Object.fromEntries(builder.scores),
  };
}

function countOutcomes(cases: readonly CaseRecord[]): Record<CaseOutcome, number> {
  const outcomes = { pass: 0, fail: 0, error: 0, skip: 0, xfail: 0, xpass: 0 };
  for (const { outcome } of cases) outcomes[outcome]++;
  return outcomes;
}

function estimate(passes: number, n: number): RateEstimate | null {
  return n === 0 ? null : { passes, n, rate: passes / n, ...wilson(passes, n) };
}

function sum<T>(items: readonly T[], value: (item: T) => number): number {
  return items.reduce((total, item) => total + value(item), 0);
}

function lineWarnings(file: string, invalid: readonly string[]): string[] {
  const shown = invalid
    .slice(0, MAX_LINE_WARNINGS)
    .map((problem) => `${file}: ${problem}; skipped`);
  const more = invalid.length - shown.length;
  return more > 0 ? [...shown, `${file}: ${more} more invalid lines; skipped`] : shown;
}

/** An error from the file system, such as ENOENT or EACCES. */
function isSystemError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && typeof (error as NodeJS.ErrnoException).code === 'string';
}
