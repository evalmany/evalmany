import { isAbsolute, relative, sep } from 'node:path';
import { readRuns } from '@trialkit/core/node';
import { type HistoryRun, readHistory } from 'trialkit';
import type { PageState } from '../page/state.js';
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
  ): Promise<PageState['events'] | undefined> {
    const ids = new Set(selection.map((row) => row['id']));
    try {
      for await (const recorded of readRuns([saved.file], { attachments: ['run'] })) {
        const found = recorded.runs.find((item) => item.runId === saved.runId && item.complete);
        if (found) {
          return [
            ...found.events.filter((event) => !('caseId' in event) || ids.has(event.caseId)),
            ...found.attachments.filter((event) => ids.has(event.caseId)),
          ];
        }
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

export type History = ReturnType<typeof createHistory>;
