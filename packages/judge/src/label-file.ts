import type { EvalCase, Span } from '@trialkit/core';
import {
  optionNames,
  parseJsonLine,
  RUN_ATTACHMENT,
  rejectUnknownKeys,
  snapshotPlainEvent,
} from '@trialkit/core/internal';
import { canonicalJson, describeValue, isPlainObject } from '@trialkit/core/util';

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1_000;
const MARGIN = 0.05;
const MARGIN_TOLERANCE = 1e-12;

interface RecordedEvent extends Readonly<Record<string, unknown>> {
  readonly type: string;
  readonly runId: string;
}

/** The evidence-bearing fields of the run reader, without its filesystem types. */
interface RecordedRun {
  readonly runId: string;
  readonly events: readonly RecordedEvent[];
  readonly attachments: readonly RecordedEvent[];
}

export interface ExportLabelsOptions {
  /** Maximum rows to export: an integer from 1 to 1000. Default: 100. */
  limit?: number | undefined;
}

/** The result of `exportLabels`. */
export interface LabelExport {
  /** The label file to fill in: one JSON Lines row for each exported output. */
  jsonl: string;
  /** Rows in `jsonl`. */
  rows: number;
  /** Eligible outputs left out because of the `limit`. */
  omitted: number;
  /** Selected outputs that cannot be written as strict JSON. */
  skipped: number;
}

export interface LabelFile {
  /** The recorded run with its `run` attachments. */
  run: RecordedRun;
  /** The contents of the completed JSON Lines file. */
  jsonl: string;
  /** Allowed class labels. Omit to use JSON booleans. */
  labels?: readonly string[] | undefined;
}

const EXPORT_OPTIONS = optionNames<ExportLabelsOptions>({ limit: true });
const FILE_KEYS = optionNames<LabelFile>({ run: true, jsonl: true, labels: true });

type Label = boolean | string;
interface Verdict {
  name: string;
  version: string;
  label: Label;
  value: number;
  threshold?: number;
}

interface TrialKey {
  id: string;
  caseId: string;
  trial: number;
}

interface Trial extends TrialKey {
  verdicts: Verdict[];
  evidence: { input: unknown; output: unknown } | undefined;
  spans: unknown;
}

/** Selects recorded outputs for human review without calling a scorer. */
export function exportLabels(run: RecordedRun, options: ExportLabelsOptions = {}): LabelExport {
  rejectUnknownKeys('exportLabels', options, EXPORT_OPTIONS);
  const { limit = DEFAULT_LIMIT } = options;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new RangeError(
      `limit must be a whole number from 1 to ${MAX_LIMIT}, got ${describeValue(limit)}`,
    );
  }
  const sorted = [...selectedTrials(run)].sort((a, b) => {
    if (a.caseId === b.caseId) return a.trial - b.trial;
    return a.caseId < b.caseId ? -1 : 1;
  });
  const lines: string[] = [];
  let omitted = 0;
  let skipped = 0;
  for (const row of sorted) {
    const line = rowText(row);
    if (line === undefined) skipped += 1;
    else if (lines.length < limit) lines.push(`${line}\n`);
    else omitted += 1;
  }
  return { jsonl: lines.join(''), rows: lines.length, omitted, skipped };
}

function trialsByCase(run: RecordedRun) {
  const attachments = byTrial(run, run.attachments, (event) => event['name'] === RUN_ATTACHMENT);
  const completed = byTrial(run, run.events, (event) => event.type === 'TrialCompleted');
  const cases = new Map<string, Trial[]>();
  for (const completion of completed.values()) {
    if (completion === null) continue;
    const { key, event } = completion;
    const attachment = attachments.get(key.id);
    if (attachment === null) continue;
    if (event['outcome'] !== 'pass' && event['outcome'] !== 'fail') continue;
    const verdicts = verdictsOf(event['scores']);
    if (verdicts.length === 0) continue;
    const trial: Trial = {
      ...key,
      verdicts,
      evidence: evidenceOf(attachment?.event['value']),
      spans: event['spans'],
    };
    const trials = cases.get(key.caseId);
    if (trials) trials.push(trial);
    else cases.set(key.caseId, [trial]);
  }
  return cases;
}

type SelectedTrial = Trial & { evidence: NonNullable<Trial['evidence']> };

function* selectedTrials(run: RecordedRun): Iterable<SelectedTrial> {
  const start = run.events[0];
  if (start?.type !== 'RunStarted' || start.runId !== run.runId || start['form'] !== 'definition') {
    throw new TypeError(
      'label files require a recorded definition-form run: a test-form body may score a value other than the recorded output; pass LabeledOutput rows to calibrate directly',
    );
  }
  for (const trials of trialsByCase(run).values()) {
    const disagrees = hasDisagreement(trials);
    for (const trial of trials) {
      if (hasEvidence(trial) && (disagrees || trial.verdicts.some(nearThreshold))) yield trial;
    }
  }
}

function rowText({ id, caseId, trial, evidence, verdicts }: SelectedTrial): string | undefined {
  try {
    return canonicalJson({ id, caseId, trial, ...evidence, verdicts, label: null });
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return undefined;
  }
}

function hasEvidence(trial: Trial): trial is SelectedTrial {
  return trial.evidence !== undefined;
}

function byTrial(
  run: RecordedRun,
  events: readonly RecordedEvent[],
  include: (event: RecordedEvent) => boolean,
) {
  const indexed = new Map<string, { key: TrialKey; event: RecordedEvent } | null>();
  for (const event of events) {
    if (event.runId !== run.runId || !include(event)) continue;
    const caseId = event['caseId'];
    const trial = event['trial'];
    if (
      typeof caseId !== 'string' ||
      caseId.length === 0 ||
      typeof trial !== 'number' ||
      !Number.isSafeInteger(trial) ||
      trial < 1
    )
      continue;
    const id = canonicalJson([run.runId, caseId, trial]);
    indexed.set(id, indexed.has(id) ? null : { key: { id, caseId, trial }, event });
  }
  return indexed;
}

function evidenceOf(value: unknown): Trial['evidence'] {
  if (isPlainObject(value) && Object.hasOwn(value, 'input') && Object.hasOwn(value, 'output')) {
    return { input: value['input'], output: value['output'] };
  }
  return undefined;
}

function proportion(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1;
}

function verdictsOf(scores: unknown): Verdict[] {
  const verdicts: Verdict[] = [];
  if (Array.isArray(scores)) {
    for (const score of scores) {
      const verdict = verdictOf(score);
      if (verdict !== undefined) verdicts.push(verdict);
    }
  }
  return verdicts;
}

function verdictOf(score: unknown): Verdict | undefined {
  if (!isPlainObject(score)) return undefined;
  const { name, version, value, pass, data } = score;
  if (
    typeof name !== 'string' ||
    typeof version !== 'string' ||
    !proportion(value) ||
    typeof pass !== 'boolean' ||
    !isPlainObject(data) ||
    !isPlainObject(data['judge'])
  )
    return undefined;
  const label = typeof data['label'] === 'string' && data['label'] !== '' ? data['label'] : pass;
  const threshold = data['threshold'];
  return {
    name,
    version,
    value,
    label,
    ...(typeof label === 'boolean' && proportion(threshold) && { threshold }),
  };
}

function nearThreshold({ threshold, value }: Verdict): boolean {
  return threshold !== undefined && Math.abs(value - threshold) <= MARGIN + MARGIN_TOLERANCE;
}

function hasDisagreement(trials: readonly Trial[]): boolean {
  const first: { boolean?: Label; string?: Label } = {};
  for (const trial of trials) {
    for (const { label } of trial.verdicts) {
      const kind = typeof label === 'boolean' ? 'boolean' : 'string';
      const previous = first[kind];
      if (previous !== undefined && previous !== label) return true;
      first[kind] = label;
    }
  }
  return false;
}

export function readLabelFile(file: LabelFile) {
  rejectUnknownKeys('calibrate label file', file, FILE_KEYS);
  if (typeof file.jsonl !== 'string') {
    throw new TypeError(
      `calibrate: jsonl must be the label file text, got ${describeValue(file.jsonl)}`,
    );
  }
  const labels = vocabulary(file.labels);
  const byId = new Map<string, SelectedTrial>();
  for (const trial of selectedTrials(file.run)) byId.set(trial.id, trial);
  const results: {
    evalCase: EvalCase<unknown>;
    output: unknown;
    label: Label;
    spans?: readonly Span[];
  }[] = [];
  const seen = new Set<string>();
  for (const [index, line] of file.jsonl.split(/\r\n|\n|\r/u).entries()) {
    if (!/[^ \t]/u.test(line)) continue;
    const prefix = `calibrate: row ${index + 1}`;
    const row = parseRow(line, prefix);
    const id = row['id'];
    const trial = typeof id === 'string' ? byId.get(id) : undefined;
    if (trial === undefined || rowText(trial) === undefined) {
      throw new TypeError(
        `${prefix}: id ${describeValue(id)} does not match a trial selected from this run; use the exported id`,
      );
    }
    const label = readLabel(row['label'], labels, prefix);
    if (seen.has(trial.id)) {
      throw new TypeError(`${prefix}: duplicate id ${describeValue(id)}; keep one row per trial`);
    }
    seen.add(trial.id);
    const { input, output } = trial.evidence;
    results.push({
      evalCase: { id: trial.id, input: snapshotPlainEvent(input) },
      output,
      label,
      ...(trial.spans !== undefined && { spans: trial.spans as readonly Span[] }),
    });
  }
  if (results.length === 0)
    throw new TypeError('calibrate: no label rows; fill an exported label file');
  return results;
}

function parseRow(line: string, prefix: string): Record<string, unknown> {
  const { value, reason } = parseJsonLine(line, true);
  if (reason !== undefined) throw new TypeError(`${prefix}: ${reason}`);
  if (!isPlainObject(value)) throw new TypeError(`${prefix}: expected a JSON object`);
  return value;
}

function vocabulary(labels: LabelFile['labels']): Set<string> | undefined {
  if (labels === undefined) return undefined;
  if (Array.isArray(labels) && labels.length > 0) {
    const allowed = new Set<string>();
    for (const label of labels) {
      if (typeof label !== 'string' || label === '' || allowed.has(label)) break;
      allowed.add(label);
    }
    if (allowed.size === labels.length) return allowed;
  }
  throw new TypeError(
    `calibrate: labels must be a list of distinct nonempty strings, got ${describeValue(labels)}`,
  );
}

function readLabel(value: unknown, labels: Set<string> | undefined, prefix: string): Label {
  if (labels === undefined && typeof value === 'boolean') return value;
  if (labels !== undefined && typeof value === 'string' && labels.has(value)) return value;
  const expected =
    labels === undefined ? 'a JSON boolean (true or false)' : describeValue([...labels].sort());
  throw new TypeError(`${prefix}: label ${describeValue(value)} is not allowed; use ${expected}`);
}
