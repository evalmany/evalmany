import type { CaseOutcome, Span } from '@evalmany/core';
import {
  isLogEntry,
  LOG_ATTACHMENT,
  type LogEntry,
  MAX_LOG_BYTES,
  RUN_ATTACHMENT,
  validateSpans,
} from '@evalmany/core/internal';
import type { ReadEvent, ReadRun } from '@evalmany/core/node';
import { isPlainObject } from '@evalmany/core/util';
import { addCounts, inContext, sumCounts } from '../model/counts.js';
import { pairwiseSummary } from '../model/pairwise.js';
import { estimates, stopsEarly } from '../rates.js';
import { compareNames } from '../util.js';
import { InvalidCaseEvidence, validateCaseEvidence } from './case-evidence.js';
import {
  CASE_OUTCOMES,
  type CompletedEvent,
  type DecodedEvent,
  decodeRunAttachment,
  isPositiveCount,
  type StartedEvent,
  type TrialEvent,
} from './decode.js';
import { fileWarnings, readProjected } from './projected.js';
import {
  type CaseRecord,
  type CheckRecord,
  type History,
  type HistoryRun,
  JUDGE_FIELDS,
  type PairwiseCase,
  type RecordedError,
  type ScorerRecord,
  type TrialRecord,
  type TrialRecordsByRun,
  type TrialScore,
} from './types.js';

interface RunBuilder {
  /** The tags from `CaseStarted`, per case id. */
  tags: Map<string, string[]>;
  cases: CaseRecord[];
  checks: CheckRecord[];
  trialErrors?: Map<string, RecordedError>;
  /** The `RunCompleted` event, when the run has one. */
  completion: CompletedEvent | undefined;
  trials: number;
  durationMs: number;
  tokens: HistoryRun['tokens'];
  startedTrials: number;
  cost: number;
  missingCost: boolean;
  missingCached: boolean;
  missingReasoning: boolean;
  scorerTokens: number;
  scorerCost: number;
  scorerSeen: boolean;
  missingScorerCost: boolean;
  missingScorer: boolean;
  metrics: Map<string, { values: number[]; ids: string[] }>;
  scores: Map<string, Map<string, number[]>>;
  scorers: Map<string, ScorerRecord>;
  pairwise?: Map<string, { name: string; version: string; cases: Map<string, PairwiseCase> }>;
}

/**
 * Reads the runs from JSON Lines files: each path that is a file, and the `.jsonl` files under
 * each directory, recursively (`readRuns` of `@evalmany/core/node` finds and reads them). It
 * skips invalid lines and files with a warning. A run that is in two files (a copy) is read from
 * the first file only. A path that does not exist throws.
 */
export function readHistory(paths: readonly string[]): Promise<History> {
  return loadHistory(paths, 'report');
}

export function readReplayHistory(path: string): Promise<History> {
  return loadHistory([path], 'replay');
}

/** Reads histories for a gate. Malformed sample or case evidence aborts instead of skipping the run. */
export function readComparisonHistory(paths: readonly string[]): Promise<History> {
  return loadHistory(paths, 'compare');
}

async function loadHistory(
  paths: readonly string[],
  mode: 'report' | 'replay' | 'compare',
): Promise<History> {
  const warnings: string[] = [];
  const runs: HistoryRun[] = [];
  const files: NonNullable<History['files']> = [];
  const replay = mode === 'replay';
  const results = readProjected(paths, { rejectInvalidSample: mode === 'compare' });
  for await (const [
    { file, runs: read, problems, status: fileStatus, unreadTail },
    projected,
  ] of results) {
    if (replay && problems.length > 0)
      throw new Error('eval recording contains unreadable files or invalid records');
    warnings.push(...fileWarnings(file, problems));
    const before = runs.length;
    for (const run of read) {
      warnings.push(
        ...evidenceWarnings(run).map(
          (warning) => `${file}: run ${run.runId}: ${warning}; spans omitted`,
        ),
      );
      const history = inContext(`${file}: run ${run.runId}`, () =>
        readRun(run, file, warnings, mode, projected),
      );
      if (history !== undefined) runs.push(history);
    }
    const status = read.length > 0 && runs.length === before ? 'unusable' : fileStatus;
    files.push({
      file,
      ...(status !== undefined && { status }),
      ...(mode === 'compare' && unreadTail !== undefined && { unreadTail }),
    });
  }
  return { runs, warnings, files };
}

/**
 * Reads the trials of the runs, for example the runs of the series of a summary: the task calls,
 * the valid spans and the log attachments. Reports log-evidence warnings through `onWarning`.
 */
export async function readTrials(
  runs: readonly { runId: string; file: string }[],
  onWarning?: (warning: string) => void,
): Promise<TrialRecordsByRun> {
  const runIds = [...new Set(runs.map((run) => run.runId))];
  const files = [...new Set(runs.map((run) => run.file))];
  const trials = new Map<string, Map<string, TrialRecord[]>>();
  const options = { runIds, attachments: [RUN_ATTACHMENT, LOG_ATTACHMENT] };
  for await (const [{ file, runs: read }, projected] of readProjected(files, options)) {
    for (const run of read) {
      const evidence = logEvidence(run);
      for (const warning of evidence.warnings) onWarning?.(`${file}: run ${run.runId}: ${warning}`);
      trials.set(run.runId, caseTrials(run, evidence.groups, projected));
    }
  }
  return trials;
}

/** The completed trials and any started trials with logs but no completion. */
function caseTrials(
  run: ReadRun,
  groups: readonly LogGroup[],
  projected: WeakMap<ReadEvent, DecodedEvent>,
): Map<string, TrialRecord[]> {
  const cases = new Map<string, TrialRecord[]>();
  const records = new Map<string, TrialRecord>();
  for (const event of run.events) addCompletedTrial(event, cases, records, projected);
  for (const group of groups) addTrialLogs(group, cases, records);
  for (const attachment of run.attachments) {
    if (attachment.name !== RUN_ATTACHMENT) continue;
    const call = decodeRunAttachment(attachment);
    if (!call) continue;
    const { caseId, trial, ...callRecord } = call;
    const record = records.get(JSON.stringify([caseId, trial]));
    if (record) record.run = callRecord;
  }
  for (const caseRecords of cases.values()) {
    caseRecords.sort((a, b) => a.trial - b.trial);
  }
  return cases;
}

function addCompletedTrial(
  event: ReadEvent,
  cases: Map<string, TrialRecord[]>,
  records: Map<string, TrialRecord>,
  projected: WeakMap<ReadEvent, DecodedEvent>,
): void {
  if (event.type !== 'TrialCompleted') return;
  const decoded = projected.get(event);
  if (decoded?.type !== 'TrialCompleted') return;
  const { caseId, trial, outcome, scores, error } = decoded;
  const spans = event['spans'] === undefined ? undefined : validSpans(event['spans']);
  const record: TrialRecord = {
    trial,
    outcome,
    scores,
    ...(error !== undefined && { error }),
    ...(spans !== undefined && { spans }),
  };
  records.set(JSON.stringify([caseId, trial]), record);
  const trials = cases.get(caseId) ?? [];
  trials.push(record);
  cases.set(caseId, trials);
}

function addTrialLogs(
  { caseId, trial, logs }: LogGroup,
  cases: Map<string, TrialRecord[]>,
  records: Map<string, TrialRecord>,
): void {
  const key = JSON.stringify([caseId, trial]);
  let record = records.get(key);
  if (!record) {
    record = { trial, scores: [] };
    const trials = cases.get(caseId) ?? [];
    trials.push(record);
    cases.set(caseId, trials);
    records.set(key, record);
  }
  record.logs = logs.sort((a, b) => a.sequence - b.sequence);
}

function validSpans(value: unknown): readonly Span[] | undefined {
  try {
    return validateSpans(value);
  } catch {
    return undefined;
  }
}

interface LogGroup {
  caseId: string;
  trial: number;
  logs: LogEntry[];
  sequences: Set<number>;
  bytes: number;
}

function logEvidence(run: ReadRun): { groups: LogGroup[]; warnings: string[] } {
  const started = new Set(
    run.events.flatMap((event) =>
      event.type === 'TrialStarted' &&
      typeof event['caseId'] === 'string' &&
      isPositiveCount(event['trial'])
        ? [JSON.stringify([event['caseId'], event['trial']])]
        : [],
    ),
  );
  const groups = new Map<string, LogGroup>();
  let invalid = 0;
  const encoder = new TextEncoder();
  for (const { name, caseId, trial, value } of run.attachments) {
    if (name !== LOG_ATTACHMENT) continue;
    const key = JSON.stringify([caseId, trial]);
    if (
      typeof caseId !== 'string' ||
      !isPositiveCount(trial) ||
      !started.has(key) ||
      !isLogEntry(value)
    ) {
      invalid++;
      continue;
    }
    const group = groups.get(key) ?? {
      caseId,
      trial,
      logs: [],
      sequences: new Set<number>(),
      bytes: 0,
    };
    const bytes = encoder.encode(JSON.stringify(value)).byteLength;
    if (group.sequences.has(value.sequence) || group.bytes + bytes > MAX_LOG_BYTES) {
      invalid++;
      continue;
    }
    group.logs.push(value);
    group.sequences.add(value.sequence);
    group.bytes += bytes;
    groups.set(key, group);
  }
  const warnings = invalid
    ? [`${invalid} malformed or over-limit evalmany.log.v1 attachment(s); skipped`]
    : [];
  for (const group of groups.values()) {
    const ordered = [...group.sequences].sort((a, b) => a - b);
    if (ordered.some((sequence, index) => sequence !== index + 1)) {
      warnings.push(
        `log sequence has a gap in case ${JSON.stringify(group.caseId)} trial ${group.trial}`,
      );
    }
  }
  return { groups: [...groups.values()], warnings };
}

function evidenceWarnings(run: ReadRun): string[] {
  const warnings: string[] = [];
  for (const event of run.events) {
    if (
      event.type === 'TrialCompleted' &&
      typeof event['caseId'] === 'string' &&
      isPositiveCount(event['trial']) &&
      event['spans'] !== undefined &&
      validSpans(event['spans']) === undefined
    ) {
      warnings.push(
        `invalid spans in case ${JSON.stringify(event['caseId'])} trial ${event['trial']}`,
      );
    }
  }
  return warnings;
}

function readRun(
  { events }: ReadRun,
  file: string,
  warnings: string[],
  mode: 'report' | 'replay' | 'compare',
  projected: WeakMap<ReadEvent, DecodedEvent>,
): HistoryRun | undefined {
  const first = events[0];
  const started = projected.get(first);
  if (started?.type !== 'RunStarted') throw new Error('the validated run has no start projection');
  const builder: RunBuilder = {
    tags: new Map(),
    cases: [],
    checks: [],
    completion: undefined,
    trials: 0,
    durationMs: 0,
    tokens: null,
    startedTrials: 0,
    cost: 0,
    missingCost: false,
    missingCached: false,
    missingReasoning: false,
    scorerTokens: 0,
    scorerCost: 0,
    scorerSeen: false,
    missingScorerCost: false,
    missingScorer: false,
    metrics: new Map(),
    scores: new Map(),
    scorers: new Map(),
  };
  for (const event of events) {
    if (event === first) continue;
    if (event.type === 'TrialStarted') builder.startedTrials++;
    const decoded = projected.get(event);
    if (decoded) addEvent(builder, decoded);
  }
  try {
    validateCaseEvidence(started.runId, builder.cases, started.sample);
  } catch (error) {
    if (mode !== 'report' || !(error instanceof InvalidCaseEvidence)) throw error;
    warnings.push(`${file}: ${error.message}; skipped`);
    return undefined;
  }
  builder.checks = uniqueChecks(builder.checks, file, first.runId, warnings, mode === 'replay');
  const history = buildRun(started, builder, file);
  const completion = builder.completion;
  if (mode === 'compare' && completion !== undefined) recordMissingEvidence(history, completion);
  return history;
}

function uniqueChecks(
  checks: CheckRecord[],
  file: string,
  runId: string,
  warnings: string[],
  replay: boolean,
): CheckRecord[] {
  if (checks.length < 2) return checks;
  const byName = new Map(checks.map((item) => [item.name, item]));
  if (byName.size === checks.length) return checks;
  if (replay) throw new Error('eval recording contains duplicate set-check results');
  warnings.push(`${file}: run ${runId}: duplicate set check name; last result kept`);
  return [...byName.values()];
}

function recordMissingEvidence(
  history: HistoryRun,
  { summaryCases, summaryChecks }: CompletedEvent,
): void {
  if (summaryCases !== undefined && !matchesCounts(summaryCases, history.outcomes)) {
    history.missingEvidence = 'cases';
  } else if (summaryChecks !== undefined) {
    const counts = { pass: 0, fail: 0, error: 0, skip: 0 };
    for (const { outcome } of history.checks) counts[outcome]++;
    if (!matchesCounts(summaryChecks, counts)) history.missingEvidence = 'checks';
  }
}

function matchesCounts(recorded: unknown, counts: Record<string, number>): boolean {
  if (!isPlainObject(recorded)) return false;
  for (const key in recorded) if (!Object.hasOwn(counts, key) && recorded[key] !== 0) return false;
  for (const key in counts) {
    const value = Object.hasOwn(recorded, key) ? recorded[key] : 0;
    if (value !== counts[key]) return false;
  }
  return true;
}

function addEvent(run: RunBuilder, event: DecodedEvent): void {
  if (event.type === 'CaseStarted') {
    run.tags.set(event.caseId, event.tags);
    run.trialErrors?.delete(event.caseId);
  }
  if (event.type === 'CaseCompleted') {
    const error =
      event.record.outcome === 'error' ? run.trialErrors?.get(event.record.caseId) : undefined;
    run.cases.push({
      ...event.record,
      tags: run.tags.get(event.record.caseId) ?? event.record.tags ?? [],
      ...(error !== undefined && { error }),
    });
  }
  if (event.type === 'CheckCompleted') run.checks.push(event.record);
  if (event.type === 'TrialCompleted') addTrial(run, event);
  if (event.type === 'RunCompleted') run.completion = event;
}

function addTrial(
  run: RunBuilder,
  { caseId, durationMs, usage, scorerUsage, metrics, scores, errorDetail }: TrialEvent,
): void {
  if (errorDetail !== undefined) {
    run.trialErrors ??= new Map();
    if (!run.trialErrors.has(caseId)) run.trialErrors.set(caseId, errorDetail);
  }
  run.trials++;
  run.durationMs += durationMs;
  addTrialUsage(run, usage, scorerUsage);
  for (const [name, value] of Object.entries(metrics ?? {})) {
    const metric = run.metrics.get(name) ?? { values: [], ids: [] };
    metric.values.push(value);
    metric.ids.push(caseId);
    run.metrics.set(name, metric);
  }
  for (const score of scores) {
    let versions = run.scores.get(score.name);
    if (!versions) {
      versions = new Map();
      run.scores.set(score.name, versions);
    }
    const values = versions.get(score.version);
    if (values) values.push(score.value);
    else versions.set(score.version, [score.value]);
    addPairwise(run, caseId, score);
    addScorer(run, score);
  }
}

/** Count only recognized preference verdicts; missing order metadata stays unknown. */
function addPairwise(run: RunBuilder, caseId: string, score: TrialScore): void {
  const { name, version, label, orderConsistent } = score;
  if (label !== 'candidate' && label !== 'baseline' && label !== 'tie') return;
  run.pairwise ??= new Map();
  const key = JSON.stringify([name, version]);
  let scorer = run.pairwise.get(key);
  if (!scorer) {
    scorer = { name, version, cases: new Map() };
    run.pairwise.set(key, scorer);
  }
  let item = scorer.cases.get(caseId);
  if (!item) {
    item = {
      caseId,
      candidate: 0,
      baseline: 0,
      tie: 0,
      orderFlips: 0,
      orderReported: 0,
      agreedNotWorse: 0,
    };
    scorer.cases.set(caseId, item);
  }
  item[label]++;
  if (orderConsistent !== undefined) {
    item.orderReported++;
    if (orderConsistent && label !== 'baseline') item.agreedNotWorse++;
    if (!orderConsistent) item.orderFlips++;
  }
}

/** Accumulates the values from a trial without treating a missing cost as zero. */
function addTrialUsage(
  run: RunBuilder,
  usage: TrialEvent['usage'],
  scorerUsage: TrialEvent['scorerUsage'],
): void {
  if (usage) {
    const previous = run.tokens;
    const tokens: NonNullable<HistoryRun['tokens']> = {
      input: addCounts('input tokens', previous?.input ?? 0, usage.input),
      output: addCounts('output tokens', previous?.output ?? 0, usage.output),
    };
    if (usage.cached !== undefined) {
      tokens.cached = addCounts('cached tokens', previous?.cached ?? 0, usage.cached);
    }
    if (usage.reasoning !== undefined) {
      tokens.reasoning = addCounts('reasoning tokens', previous?.reasoning ?? 0, usage.reasoning);
    }
    run.tokens = tokens;
  }
  if (usage?.cached === undefined) run.missingCached = true;
  if (usage?.reasoning === undefined) run.missingReasoning = true;
  if (usage?.cost === undefined) run.missingCost = true;
  else run.cost += usage.cost;
  addScorerUsage(run, scorerUsage);
}

function addScorerUsage(run: RunBuilder, scorerUsage: TrialEvent['scorerUsage']): void {
  if (!scorerUsage) {
    run.missingScorer = true;
    return;
  }
  run.scorerSeen = true;
  run.scorerTokens = addCounts(
    'scorer tokens',
    run.scorerTokens,
    scorerUsage.input,
    scorerUsage.output,
  );
  if (scorerUsage.cost === undefined) run.missingScorerCost = true;
  else run.scorerCost += scorerUsage.cost;
}

/** Remembers the version of the scorer and the judge fields of the score, once each. */
function addScorer(run: RunBuilder, { name, version, judge }: TrialScore): void {
  let scorer = run.scorers.get(name);
  if (!scorer) {
    scorer = { name, versions: [], judge: { template: [], model: [], promptHash: [] } };
    run.scorers.set(name, scorer);
  }
  if (!scorer.versions.includes(version)) scorer.versions.push(version);
  for (const field of JUDGE_FIELDS) {
    const value = judge[field];
    if (value === undefined) continue;
    const values = scorer.judge[field] ?? [];
    if (!values.includes(value)) {
      values.push(value);
      scorer.judge[field] = values;
    }
  }
}

function buildRun(started: StartedEvent, builder: RunBuilder, file: string): HistoryRun {
  const { cases, completion } = builder;
  const outcomes = countOutcomes(cases);
  const rates = estimates(cases, !stopsEarly(started.policy));
  const usage = runUsage(builder);
  return {
    runId: started.runId,
    evalName: started.evalName,
    time: started.time,
    labels: started.labels,
    ...(started.config !== undefined && { config: started.config }),
    ...(started.configHash !== undefined && { configHash: started.configHash }),
    dataset: started.dataset,
    ...(started.sample !== undefined && { sample: started.sample }),
    policy: started.policy,
    completed: completion !== undefined,
    ok: completion?.ok ?? null,
    ...(completion?.stoppedBy !== undefined && { stoppedBy: completion.stoppedBy }),
    ...(completion?.errorClass !== undefined && { errorClass: completion.errorClass }),
    file,
    cases,
    checks: builder.checks,
    outcomes,
    casePassRate: rates.cases,
    trialPassRate: rates.trials,
    errors: sumCounts('errors', cases, (c) => c.errors),
    trials: builder.trials,
    ...usage,
    metrics: Object.fromEntries(
      Array.from(builder.metrics, ([name, metric]) => [name, metric.values]),
    ),
    ...(builder.metrics.size > 0 && {
      metricCaseIds: Object.fromEntries(
        Array.from(builder.metrics, ([name, metric]) => [name, metric.ids]),
      ),
    }),
    meanTrialMs: builder.trials === 0 ? null : builder.durationMs / builder.trials,
    scores: Object.fromEntries(
      Array.from(builder.scores, ([name, versions]) => [name, Object.fromEntries(versions)]),
    ),
    ...(builder.pairwise && {
      pairwise: [...builder.pairwise.values()]
        .map(({ name, version, cases: perCase }) =>
          pairwiseSummary(name, version, [...perCase.values()]),
        )
        .sort((a, b) => compareNames(a.name, b.name) || compareNames(a.version, b.version)),
    }),
    scorers: [...builder.scorers.values()]
      .map(sortedScorer)
      .sort((a, b) => compareNames(a.name, b.name)),
  };
}

/** Usage of a run, including summary usage from trials that skipped. */
function runUsage(
  builder: RunBuilder,
): Pick<HistoryRun, 'tokens' | 'cost' | 'scorerTokens' | 'scorerCost'> {
  const recorded = builder.completion?.usage;
  const completeTrials = builder.startedTrials <= builder.trials;
  const completeCost = builder.trials > 0 && completeTrials && !builder.missingCost;
  const scorer = builder.completion?.scorerUsage;
  let scorerTokens: number | null = null;
  if (scorer) scorerTokens = addCounts('scorer tokens', scorer.input, scorer.output);
  else if (completeTrials && builder.scorerSeen && !builder.missingScorer)
    scorerTokens = builder.scorerTokens;
  let scorerCost: number | null = null;
  if (scorer) scorerCost = scorer.cost ?? null;
  else if (
    completeTrials &&
    builder.scorerSeen &&
    !builder.missingScorer &&
    !builder.missingScorerCost
  )
    scorerCost = builder.scorerCost;
  let cost: number | null = null;
  if (recorded) cost = recorded.cost ?? null;
  else if (completeCost) cost = builder.cost;
  return {
    tokens: runTokens(builder, completeTrials),
    cost,
    scorerTokens,
    scorerCost,
  };
}

function runTokens(builder: RunBuilder, completeTrials: boolean): HistoryRun['tokens'] {
  const recorded = builder.completion?.usage;
  const hasRecorded =
    recorded &&
    (builder.tokens ||
      recorded.input ||
      recorded.output ||
      recorded.cached !== undefined ||
      recorded.reasoning !== undefined);
  const raw = hasRecorded ? recorded : builder.tokens;
  if (!raw) return null;
  const tokens: NonNullable<HistoryRun['tokens']> = { input: raw.input, output: raw.output };
  if ((hasRecorded || (completeTrials && !builder.missingCached)) && raw.cached !== undefined)
    tokens.cached = raw.cached;
  if ((hasRecorded || (completeTrials && !builder.missingReasoning)) && raw.reasoning !== undefined)
    tokens.reasoning = raw.reasoning;
  return tokens;
}

function countOutcomes(cases: readonly CaseRecord[]): Record<CaseOutcome, number> {
  const zero = Object.fromEntries(CASE_OUTCOMES.map((outcome) => [outcome, 0]));
  const outcomes = zero as Record<CaseOutcome, number>;
  for (const { outcome } of cases) outcomes[outcome]++;
  return outcomes;
}

function sortedScorer({ name, versions, judge }: ScorerRecord): ScorerRecord {
  return {
    name,
    versions: versions.sort(compareNames),
    judge: {
      template: judge.template.sort(compareNames),
      model: judge.model.sort(compareNames),
      promptHash: judge.promptHash.sort(compareNames),
      ...(judge.settingsHash !== undefined && {
        settingsHash: judge.settingsHash.sort(compareNames),
      }),
      ...(judge.promptSource !== undefined && {
        promptSource: judge.promptSource.sort(compareNames),
      }),
      ...(judge.replyModel !== undefined && { replyModel: judge.replyModel.sort(compareNames) }),
    },
  };
}
