export { compareRuns } from './model/compare.js';
export { summarizeHistory } from './model/summary.js';
export type {
  CaseFlip,
  CompareOptions,
  Comparison,
  EvalComparison,
  GateRule,
  HistorySummary,
  PassRateChanges,
  SummaryOptions,
} from './model/types.js';
export { readComparisonHistory, readHistory, readTrials } from './read/history.js';
export type {
  History,
  HistoryRun,
  RateEstimate,
  TrialRecord,
  TrialRecordsByRun,
} from './read/types.js';
export { renderComparison } from './render/comparison.js';
export { renderReport } from './render/report.js';
