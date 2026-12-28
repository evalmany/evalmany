import { isAbsolute, sep } from 'node:path';
import type { CaseOutcome, Span } from '@evalmany/core';
import { validateSpans } from '@evalmany/core/internal';
import { relative } from '@evalmany/core/internal/node';
import { type ReadEvent, type ReadRun, readRuns } from '@evalmany/core/node';
import { isPlainObject } from '@evalmany/core/util';
import { type HistoryRun, readHistory } from 'evalmany';
import type { TrialView, ViewEvent } from '../page/state.js';
import type { JsonObject, LoadValue, RunValue } from '../protocol.js';
import { findReusableSavedRun } from './saved-run.js';

export interface SavedSelection {
  loaded: LoadValue;
  loadedCases: JsonObject[];
  selection: JsonObject[];
  trials: number;
}

/** Keeps the history cache and checks every run path before reading it. */
export function createHistory(historyPath: string) {
  let cachedRuns: HistoryRun[] | undefined;

  async function savedRuns(): Promise<HistoryRun[]> {
    if (cachedRuns !== undefined) return cachedRuns;
    try {
      cachedRuns = (await readHistory([historyPath])).runs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      cachedRuns = [];
    }
    return cachedRuns;
  }

  function reusableRun(runs: readonly HistoryRun[], draft: SavedSelection): HistoryRun | undefined {
    return findReusableSavedRun(runs, {
      evalName: draft.loaded.evalName,
      savedConfig: draft.loaded.config,
      labels: draft.loaded.labels,
      loadedCases: draft.loadedCases,
      selection: draft.selection,
      trials: draft.trials,
      policy: draft.loaded.policy,
      scorers: draft.loaded.scorers,
    });
  }

  async function historyFile(runFile: string): Promise<HistoryRun[]> {
    const path = relative(historyPath, runFile);
    if (
      !isAbsolute(runFile) ||
      path === '' ||
      path === '..' ||
      path.startsWith(`..${sep}`) ||
      isAbsolute(path)
    ) {
      throw new Error('Child returned a run file outside the history folder');
    }
    const history = await readHistory([runFile]);
    if (cachedRuns !== undefined) {
      cachedRuns = [...cachedRuns.filter((item) => item.file !== runFile), ...history.runs];
    }
    return history.runs;
  }

  async function historyRun(result: Pick<RunValue, 'runId' | 'file'>): Promise<HistoryRun> {
    const found = (await historyFile(result.file)).find((item) => item.runId === result.runId);
    if (!found) throw new Error('Run was not found in its history file');
    return found;
  }

  async function savedEvents(
    saved: HistoryRun,
    selection: readonly JsonObject[],
  ): Promise<ViewEvent[] | undefined> {
    const ids = new Set(selection.map((row) => row['id']));
    try {
      for await (const recorded of readRuns([saved.file], {
        runIds: [saved.runId],
        attachments: ['run'],
      })) {
        const found = recorded.runs.find((item) => item.runId === saved.runId && item.complete);
        if (found) return displayEvents(found, ids);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return undefined;
  }

  return {
    savedRuns,
    reusableRun,
    historyFile,
    historyRun,
    savedEvents,
    invalidate() {
      cachedRuns = undefined;
    },
    forget(file: string) {
      cachedRuns = cachedRuns?.filter((item) => item.file !== file);
    },
  };
}

function displayEvents(run: ReadRun, ids: ReadonlySet<unknown>): ViewEvent[] {
  const events: ViewEvent[] = [];
  for (const source of [run.events, run.attachments]) {
    for (const event of source) {
      const shown = savedEvent(event, ids);
      if (shown !== undefined) events.push(shown);
    }
  }
  return events;
}

function savedEvent(event: ReadEvent, ids: ReadonlySet<unknown>): ViewEvent | undefined {
  const { type, runId, caseId, trial, name, value, outcome, reason } = event;
  if (type === 'RunStarted' || type === 'RunCompleted') return { type, runId };
  if (typeof caseId !== 'string' || !ids.has(caseId)) return undefined;
  if (type === 'CaseCompleted' && isCaseOutcome(outcome)) {
    return { type, runId, caseId, outcome, ...(typeof reason === 'string' && { reason }) };
  }
  if (typeof trial !== 'number' || !Number.isSafeInteger(trial) || trial < 1) return undefined;
  if (type === 'TrialStarted') return { type, runId, caseId, trial };
  if (type === 'AttachmentAdded' && name === 'run')
    return { type, runId, caseId, trial, name, value };
  if (
    type === 'TrialCompleted' &&
    (outcome === 'pass' || outcome === 'fail' || outcome === 'error')
  )
    return { type, runId, caseId, trial, outcome, ...savedTrialEvidence(event) };
  return undefined;
}

const CASE_OUTCOMES = {
  pass: true,
  fail: true,
  error: true,
  skip: true,
  xfail: true,
  xpass: true,
} satisfies Record<CaseOutcome, true>;

function isCaseOutcome(value: unknown): value is CaseOutcome {
  return typeof value === 'string' && Object.hasOwn(CASE_OUTCOMES, value);
}

function savedTrialEvidence({
  scores,
  error,
  spans,
  usage,
}: ReadEvent): Pick<TrialView, 'scores' | 'error' | 'spans' | 'usage'> {
  const checkedSpans = savedSpans(spans);
  return {
    scores: Array.isArray(scores) ? scores.filter(savedScore) : [],
    ...(isPlainObject(error) &&
      typeof error['name'] === 'string' &&
      typeof error['message'] === 'string' && {
        error: { name: error['name'], message: error['message'] },
      }),
    ...(checkedSpans !== undefined && { spans: checkedSpans }),
    ...(isPlainObject(usage) &&
      typeof usage['inputTokens'] === 'number' &&
      typeof usage['outputTokens'] === 'number' && { usage }),
  };
}

function savedScore(value: unknown): value is TrialView['scores'][number] {
  if (!isPlainObject(value)) return false;
  const { name, value: score, pass, reason } = value;
  return (
    typeof name === 'string' &&
    typeof score === 'number' &&
    score >= 0 &&
    score <= 1 &&
    typeof pass === 'boolean' &&
    (reason === undefined || typeof reason === 'string')
  );
}

function savedSpans(value: unknown): readonly Span[] | undefined {
  if (value === undefined) return undefined;
  try {
    return validateSpans(value);
  } catch {
    return undefined;
  }
}

export type History = ReturnType<typeof createHistory>;
