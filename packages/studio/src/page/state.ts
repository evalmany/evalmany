// What the page renders: the server's state for one browser tab.

import type {
  AttachmentAdded,
  CaseCompleted,
  ErrorInfo,
  Score,
  TrialCompleted,
  TrialkitEvent,
  TrialStarted,
} from '@trialkit/core';
import type { StudioComparison } from '../comparison-result.js';
import type { JsonObject, LoadValue } from '../protocol.js';

/** The fields of a completed trial that the page uses, from live or saved evidence. */
export type TrialView = Pick<
  TrialCompleted,
  'type' | 'runId' | 'caseId' | 'trial' | 'outcome' | 'spans'
> & {
  scores: readonly Pick<Score, 'name' | 'value' | 'pass' | 'reason'>[];
  error?: Pick<ErrorInfo, 'name' | 'message'> | undefined;
  usage?: unknown;
};

export type ViewEvent =
  | TrialView
  | Pick<TrialStarted, 'type' | 'runId' | 'caseId' | 'trial'>
  | Pick<CaseCompleted, 'type' | 'runId' | 'caseId' | 'outcome' | 'reason'>
  | Pick<AttachmentAdded, 'type' | 'runId' | 'caseId' | 'trial' | 'name' | 'value'>
  | { type: 'RunStarted' | 'RunCompleted' | 'CaseStarted' | 'CheckCompleted'; runId: string };

/** One run as the Trials area shows it. */
export interface RunView<E = ViewEvent> {
  /** The rows that the run ran, in the order of its cases. */
  cases: JsonObject[];
  events: E[];
  /** Set when the run completed. */
  runId?: string | undefined;
}

/** The saved side of a comparison: the run of the saved config, and where it came from. */
export interface SavedSide {
  runId: string;
  /** The start time of the run, ISO 8601. */
  time: string;
  /** True when the comparison reused an earlier run, false when it ran the saved config now. */
  reused: boolean;
}

/** Your changes and the saved config, run on one snapshot (`/run-pair`). */
export interface PairView {
  saved: RunView;
  /** Your changes: the config and the cases that the page shows. */
  draft: RunView<TrialkitEvent>;
  /** Set once the run of the saved config is found or completed. */
  savedSide?: SavedSide | undefined;
  /** `undefined` until the runs end; `refused` says why the two runs have no comparison. */
  comparison?: StudioComparison | { refused: string } | undefined;
}

export interface PageState {
  loaded: LoadValue | undefined;
  config: JsonObject;
  cases: JsonObject[];
  selected: number[];
  trials: number;
  /** Revision of the positional editor fields. */
  version: number;
  /** The events of the run that Trials shows, when `pair` is not set. */
  events: TrialkitEvent[];
  /** The rows of that run. */
  runCases: JsonObject[];
  /** When set, Trials and the comparison show the pair instead of `events`. */
  pair?: PairView | undefined;
  busy: 'load' | 'run' | 'pair-saved' | 'pair-draft' | 'save' | undefined;
  error: string | undefined;
  /** What the last action reported when it did not fail, for example `Saved.` */
  notice: string | undefined;
  /** The form as the browser sent it, kept while it is invalid. */
  form: URLSearchParams | undefined;
  /** The id of the completed run that Trials shows, when `pair` is not set. */
  headId: string | undefined;
  /**
   * True from the start of Run without comparing until a comparison starts. Compare then says that
   * no comparison was asked for, also when the run ended before its first event.
   */
  singleRunRequested: boolean;
  policyCurrent: boolean;
  /** True when the policy of `loaded` comes from a run, not from the saved config. */
  policyFromRun: boolean;
  /** True when Run and compare can reuse a run of the saved config for the selection, so that it runs only your changes. */
  reusableSavedRun: boolean;
  canSave: boolean;
  /** Changed or new row versions not exercised by the completed draft run. */
  unrunCases?: string[];
  /** True when you changed the config or the cases after the run or the pair that Trials shows. */
  runStale: boolean;
}

/** A test file without a case source has no cases until its first run lists them. */
export function discovering(state: PageState): boolean {
  return state.loaded?.casesFromRun === true && state.cases.length === 0;
}

/** True while a run, or a side of a pair, is running: the only time that Trials changes. */
export function runActive(state: PageState): boolean {
  return state.busy === 'run' || state.busy === 'pair-saved' || state.busy === 'pair-draft';
}

/** The id of a case row, as text. */
export function rowId(row: JsonObject): string {
  const { id } = row;
  return String(id ?? '');
}
