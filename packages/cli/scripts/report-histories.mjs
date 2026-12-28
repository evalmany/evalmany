// Expands a row of spec/fixtures/cli/report-cases.json into history files and runs `report` on them.
// The generator and the tests share it, so each of them reads the same histories. spec/cli.md
// describes the rows.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const LOG = 'evalmany.log.v1';

/** The strings of a copy: `{n}` is its number, and a string that is `{n}` is the number. */
function fill(value, n) {
  if (typeof value === 'string') return value === '{n}' ? n : value.replaceAll('{n}', String(n));
  if (Array.isArray(value)) return value.map((item) => fill(item, n));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item, n)]));
  }
  return value;
}

/** Replaces each object of a list that has `repeat` by its copies. Inner lists expand first. */
function expand(value) {
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      const done = expand(item);
      if (done === null || typeof done !== 'object' || Array.isArray(done) || !('repeat' in done)) {
        return [done];
      }
      const { repeat, from = 1, ...copy } = done;
      return Array.from({ length: repeat }, (_, index) => fill(copy, from + index));
    });
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item)]));
  }
  return value;
}

function time(minute) {
  const part = (value) => String(value).padStart(2, '0');
  return `2026-11-01T${part(Math.floor(minute / 60))}:${part(minute % 60)}:00.000Z`;
}

function defaultOutcome(trials) {
  if (trials.every((outcome) => outcome === 'pass')) return 'pass';
  return trials.every((outcome) => outcome === 'error') ? 'error' : 'fail';
}

function trialEvents(item, outcome, trial) {
  const { id, usage, scorerUsage, metrics, scores = [], durationMs = 100, spans } = item;
  return [
    { type: 'TrialStarted', caseId: id, trial },
    {
      type: 'TrialCompleted',
      caseId: id,
      trial,
      outcome,
      scores,
      durationMs,
      ...(usage !== undefined && { usage }),
      ...(scorerUsage !== undefined && { usageBy: { scorers: scorerUsage } }),
      ...(metrics !== undefined && { metrics }),
      ...(spans !== undefined && trial === 1 && { spans }),
    },
  ];
}

function caseEvents(item) {
  const { id, tags = [], trials = ['pass'], reason, attachments = [], unfinished = 0 } = item;
  const count = (outcome) => trials.filter((result) => result === outcome).length;
  const events = [{ type: 'CaseStarted', caseId: id, tags }];
  for (const [index, outcome] of trials.entries())
    events.push(...trialEvents(item, outcome, index + 1));
  for (let trial = trials.length + 1; trial <= trials.length + unfinished; trial++) {
    events.push({ type: 'TrialStarted', caseId: id, trial });
  }
  for (const attachment of attachments) {
    events.push({ type: 'AttachmentAdded', caseId: id, trial: 1, name: LOG, ...attachment });
  }
  events.push({
    type: 'CaseCompleted',
    caseId: id,
    outcome: item.outcome ?? defaultOutcome(trials),
    ...(reason !== undefined && { reason }),
    passes: count('pass'),
    failures: count('fail'),
    errors: count('error'),
  });
  return events;
}

function runEvents(run, position) {
  const { minute = 600, evalName = 'classify', labels = {}, trials = 1, verdict = 'all' } = run;
  const { earlyStop = false, dataset = 'a', size = 3, complete = true, cases = [] } = run;
  const base = {
    schemaVersion: 1,
    runId: `00000000-0000-4000-8000-${String(position).padStart(12, '0')}`,
    time: run.time ?? time(minute),
  };
  return [
    {
      ...base,
      type: 'RunStarted',
      evalName,
      dataset: { id: 'tickets', hash: `sha256:${dataset.repeat(64)}`, size },
      ...(run.sample !== undefined && { sample: run.sample }),
      library: { name: '@evalmany/core', version: '0.1.0' },
      policy: { trials, verdict, earlyStop, errorRetries: 0 },
      labels,
    },
    ...cases.flatMap((item) => caseEvents(item).map((event) => ({ ...base, ...event }))),
    ...(complete
      ? [
          {
            ...base,
            type: 'RunCompleted',
            summary: { cases: {}, checks: {}, ok: true, durationMs: 1 },
          },
        ]
      : []),
  ];
}

/** The events of each file of a row, by file name, in order of first use. */
export function historyFiles(row) {
  const files = new Map();
  for (const [index, run] of expand(row.runs).entries()) {
    const name = run.file ?? 'a.jsonl';
    const events = files.get(name) ?? [];
    events.push(...runEvents(run, index + 1));
    files.set(name, events);
  }
  return files;
}

/**
 * Writes the files of the row under `hist/` of a new folder, runs `report` there with `main` on each
 * file and then the arguments of the row, and removes the folder. Returns the code and the output.
 */
export async function runReport(row, main) {
  const directory = await mkdtemp(join(tmpdir(), 'evalmany-report-'));
  const previous = process.cwd();
  try {
    await mkdir(join(directory, 'hist'));
    const files = historyFiles(row);
    for (const [name, events] of files) {
      const lines = events.map((event) => `${JSON.stringify(event)}\n`).join('');
      await writeFile(join(directory, 'hist', name), lines);
    }
    process.chdir(directory);
    let stdout = '';
    let stderr = '';
    const paths = [...files.keys()].map((name) => `hist/${name}`);
    const code = await main(['report', ...paths, ...row.args], {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    });
    return { code, stdout, stderr };
  } finally {
    process.chdir(previous);
    await rm(directory, { recursive: true, force: true });
  }
}
