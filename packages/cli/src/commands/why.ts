import { existsSync } from 'node:fs';
import type { ReadEvent, ReadRun } from '@evalmany/core/node';
import { isPlainObject } from '@evalmany/core/util';
import {
  type DecodedEvent,
  isPositiveCount,
  type StartedEvent,
  type TrialEvent,
} from '../read/decode.js';
import { fileWarnings, readProjected } from '../read/projected.js';
import type { CaseRecord, RunPolicy, TrialScore } from '../read/types.js';
import { byStartTime, compareNames, firstCodePoints } from '../util.js';
import { UsageError, type WhyArgs } from './args.js';
import { type Io, toJson, warn } from './output.js';
import { rerunHint } from './rerun.js';

const LIMIT = 20;
const TEXT_LIMIT = 300;
const WARNING_LIMIT = 10;

type CaseEvidence = Omit<CaseRecord, 'tags'>;
interface TrialEvidence {
  event?: ReadEvent;
  completed?: TrialEvent;
  attachments: string[];
  omittedAttachments: number;
}

interface Selection {
  started: StartedEvent;
  cases: Map<string, CaseEvidence>;
  trials: Map<number, TrialEvidence>;
}

interface Explanation {
  runId: string;
  evalName: string;
  caseId: string;
  outcome: CaseRecord['outcome'] | null;
  reason?: string;
  verdict: RunPolicy['verdict'];
  trials: ExplainedTrial[];
  omittedTrials: number;
}

interface ExplainedTrial {
  trial: number;
  outcome: TrialEvent['outcome'] | null;
  scores: ExplainedScore[];
  error?: { name: string; message: string };
  errorClass?: 'infrastructure' | 'misuse';
  attachments: string[];
  omittedScores: number;
  omittedAttachments: number;
}

type ExplainedScore = Omit<TrialScore, 'judge' | 'label' | 'orderConsistent'> & {
  judge?: Record<string, string>;
};

export async function why(args: WhyArgs, io: Io): Promise<number> {
  const { paths, caseId, format } = args;
  for (const path of paths) {
    if (!existsSync(path))
      throw new UsageError(
        `${path}: no such file or directory; run an eval or pass a history path`,
      );
  }
  let warnings = 0;
  const { selected, ids, names } = await search(args, (warning) => {
    if (warnings++ < WARNING_LIMIT) warn(io, shown(clipped(warning)).slice(1, -1));
  });
  if (warnings > WARNING_LIMIT)
    warn(io, `${warnings - WARNING_LIMIT} more history warnings omitted`);
  if (!selected) {
    const nearest = nearestCases(caseId, ids).map((id) => shown(clipped(id)));
    const hint = nearest.length
      ? ` Nearest case ids: ${nearest.join(', ')}.`
      : ' Check --eval, --run, and the history paths.';
    io.stderr(`evalmany why: no case ${shown(clipped(caseId))} in the selected runs.${hint}\n`);
    return 1;
  }
  const result = explain(selected, caseId);
  names?.delete(selected.started.evalName);
  io.stdout(format === 'json' ? toJson(result) : render(result, names) + rerunHint(selected.cases));
  return 0;
}

async function search(args: WhyArgs, onWarning: (message: string) => void) {
  let selected: Selection | undefined;
  const ids = new Set<string>();
  const names =
    args.format !== 'json' && args.evalName === undefined && args.runId === undefined
      ? new Set<string>()
      : undefined;
  for await (const { started, run, projected } of candidates(args, onWarning)) {
    if (selected && byStartTime(started, selected.started) < 0) {
      if (names && !names.has(started.evalName) && caseAppears(run, projected, args.caseId))
        names.add(started.evalName);
      continue;
    }
    const cases = collectCases(run, projected, args.caseId, selected ? undefined : ids);
    if (cases) {
      names?.add(started.evalName);
      selected = { started, cases, trials: collectTrials(run, projected, args.caseId) };
      ids.clear();
    }
  }
  return { selected, ids, names };
}

function caseAppears(
  run: ReadRun,
  projected: WeakMap<ReadEvent, DecodedEvent>,
  caseId: string,
): boolean {
  return run.events.some((event) => {
    const decoded = projected.get(event);
    if (decoded?.type === 'CaseStarted') return decoded.caseId === caseId;
    return decoded?.type === 'CaseCompleted' && decoded.record.caseId === caseId;
  });
}

async function* candidates(
  { paths, caseId, evalName, runId }: WhyArgs,
  onWarning: (message: string) => void,
) {
  for await (const [{ file, runs, problems }, projected] of readProjected(paths, {
    attachmentNamesForCase: caseId,
    ...(runId !== undefined && { runIds: [runId] }),
  })) {
    for (const warning of fileWarnings(file, problems)) onWarning(warning);
    for (const run of runs) {
      const started = projected.get(run.events[0]);
      if (
        started?.type === 'RunStarted' &&
        (evalName === undefined || started.evalName === evalName)
      )
        yield { started, run, projected };
    }
  }
}

function collectCases(
  run: ReadRun,
  projected: WeakMap<ReadEvent, DecodedEvent>,
  caseId: string,
  ids: Set<string> | undefined,
): Map<string, CaseEvidence> | undefined {
  const cases = new Map<string, CaseEvidence>();
  let found = false;
  for (const event of run.events) {
    const decoded = projected.get(event);
    if (decoded?.type === 'CaseCompleted') {
      const { record } = decoded;
      cases.set(record.caseId, record);
      ids?.add(record.caseId);
      found ||= record.caseId === caseId;
    } else if (decoded?.type === 'CaseStarted') {
      ids?.add(decoded.caseId);
      found ||= decoded.caseId === caseId;
    }
  }
  return found ? cases : undefined;
}

function collectTrials(
  run: ReadRun,
  projected: WeakMap<ReadEvent, DecodedEvent>,
  caseId: string,
): Map<number, TrialEvidence> {
  const trials = new Map<number, TrialEvidence>();
  const trial = (number: number) => {
    let item = trials.get(number);
    if (!item) {
      item = { attachments: [], omittedAttachments: 0 };
      trials.set(number, item);
    }
    return item;
  };
  for (const event of run.events) {
    if (event['caseId'] !== caseId) continue;
    const decoded = projected.get(event);
    if (decoded?.type === 'TrialCompleted') {
      const item = trial(decoded.trial);
      item.completed = decoded;
      item.event = event;
    } else if (event.type === 'TrialStarted' && isPositiveCount(event['trial'])) {
      trial(event['trial']);
    }
  }
  attachNames(run.attachments, trials);
  return trials;
}

function attachNames(
  attachments: ReadRun['attachments'],
  trials: Map<number, TrialEvidence>,
): void {
  for (const { trial: number, name } of attachments) {
    const item = isPositiveCount(number) ? trials.get(number) : undefined;
    if (!item) continue;
    if (item.attachments.length < LIMIT) item.attachments.push(clipped(name));
    else item.omittedAttachments++;
  }
}

function explain({ started, cases, trials }: Selection, caseId: string): Explanation {
  const record = cases.get(caseId);
  const ordered = [...trials].sort(([a], [b]) => a - b).slice(0, LIMIT);
  return {
    runId: clipped(started.runId),
    evalName: clipped(started.evalName),
    caseId: clipped(caseId),
    outcome: record?.outcome ?? null,
    ...(record?.reason !== undefined && { reason: clipped(record.reason) }),
    verdict: started.policy.verdict,
    trials: ordered.map(([number, item]) => describeTrial(number, item)),
    omittedTrials: trials.size - ordered.length,
  };
}

function describeTrial(number: number, item: TrialEvidence): ExplainedTrial {
  const { completed, attachments, omittedAttachments } = item;
  const error = item.event?.['error'];
  const errorClass = completed?.errorDetail?.errorClass;
  const scores = completed?.scores ?? [];
  return {
    trial: number,
    outcome: completed?.outcome ?? null,
    scores: scores.slice(0, LIMIT).map(describeScore),
    ...(isPlainObject(error) &&
      typeof error['name'] === 'string' &&
      typeof error['message'] === 'string' && {
        error: { name: clipped(error['name']), message: clipped(error['message']) },
      }),
    ...(errorClass !== undefined && { errorClass }),
    attachments,
    omittedScores: Math.max(0, scores.length - LIMIT),
    omittedAttachments,
  };
}

function describeScore({ name, version, value, pass, reason, judge }: TrialScore): ExplainedScore {
  const identity = Object.entries(judge);
  return {
    name: clipped(name),
    version: clipped(version),
    value,
    pass,
    ...(reason !== undefined && { reason: clipped(reason) }),
    ...(identity.length > 0 && {
      judge: Object.fromEntries(identity.map(([key, text]) => [key, clipped(text)])),
    }),
  };
}

function render(result: Explanation, otherEvals: Set<string> | undefined): string {
  const lines = [
    `${shown(result.caseId)}: ${result.outcome ?? 'no completion recorded'}`,
    `Eval ${shown(result.evalName)}, run ${shown(result.runId)}`,
  ];
  if (otherEvals?.size) {
    const names = [...otherEvals].sort(compareNames).map((name) => shown(clipped(name)));
    lines.push(`Case also appears in ${names.join(', ')}; use --eval to select an eval.`);
  }
  lines.push(`Verdict: ${verdictText(result.verdict)}`);
  if (result.reason !== undefined) lines.push(`Reason: ${shown(result.reason)}`);
  for (const trial of result.trials) renderTrial(trial, lines);
  if (result.omittedTrials) lines.push(`… ${result.omittedTrials} more trials`);
  return `${lines.join('\n')}\n`;
}

function renderTrial(trial: ExplainedTrial, lines: string[]): void {
  lines.push(`Trial ${trial.trial}: ${trial.outcome ?? 'no completion recorded'}`);
  for (const score of trial.scores) lines.push(scoreLine(score));
  if (trial.error || trial.errorClass) lines.push(errorLine(trial));
  if (trial.attachments.length)
    lines.push(`  Attachments: ${trial.attachments.map(shown).join(', ')}`);
  if (trial.omittedScores) lines.push(`  … ${trial.omittedScores} more scores`);
  if (trial.omittedAttachments) lines.push(`  … ${trial.omittedAttachments} more attachments`);
}

function scoreLine({ judge, name, version, value, pass, reason }: ExplainedScore): string {
  const title = judge
    ? `Judge ${shown(name)} (${shown(version).slice(1, -1)})`
    : `Score ${shown(`${name}@${version}`)}`;
  const explanation = reason === undefined ? '' : ` — ${shown(reason)}`;
  return `  ${title}: ${value} (${pass ? 'pass' : 'fail'})${explanation}`;
}

function errorLine({ error, errorClass }: ExplainedTrial): string {
  const classification = errorClass ? ` (${errorClass})` : '';
  const detail = error ? `: ${shown(error.name)} — ${shown(error.message)}` : '';
  return `  Error${classification}${detail}`;
}

function verdictText(verdict: RunPolicy['verdict']): string {
  return typeof verdict === 'string' ? verdict : `at least ${verdict.atLeast} passes`;
}

function codePointCount(text: string): number {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

function clipped(text: string): string {
  const { text: start, rest } = firstCodePoints(text, TEXT_LIMIT);
  return rest === '' ? text : `${start}… (+${codePointCount(rest)} chars)`;
}

function shown(value: string): string {
  return JSON.stringify(value).replace(
    /[\x7f-\x9f\u2028\u2029]/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

function nearestCases(query: string, ids: Iterable<string>): string[] {
  const { prefix, trailing } = idParts(query);
  const best: { id: string; distance: number }[] = [];
  for (const id of ids) {
    const parts = idParts(id);
    const distance = editDistance(prefix, parts.prefix) + Math.abs(trailing - parts.trailing);
    best.push({ id, distance });
    best.sort((a, b) => a.distance - b.distance || compareNames(a.id, b.id));
    if (best.length > 5) best.pop();
  }
  return best.map(({ id }) => id);
}

function idParts(id: string): { prefix: string[]; trailing: number } {
  const { text, rest } = firstCodePoints(id, TEXT_LIMIT);
  return { prefix: Array.from(text), trailing: codePointCount(rest) };
}

function editDistance(a: readonly string[], b: readonly string[]): number {
  const row = a.map((_, index) => index + 1);
  for (const [y, char] of b.entries()) {
    let diagonal = y;
    let left = y + 1;
    for (const [x, other] of a.entries()) {
      const up = row[x] ?? 0;
      left = Math.min(left + 1, up + 1, diagonal + Number(char !== other));
      row[x] = left;
      diagonal = up;
    }
  }
  return row.at(-1) ?? b.length;
}
