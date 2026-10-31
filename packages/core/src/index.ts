export { evaluateCheck, type RateOptions, rate, tag } from './checks.js';
export { infrastructureError, isInfrastructureError } from './errors.js';
export {
  type AttachmentAdded,
  type CaseCompleted,
  type CaseStarted,
  type CheckCompleted,
  type Reporter,
  type RunCompleted,
  type RunStarted,
  SCHEMA_VERSION,
  type TrialCompleted,
  type TrialkitEvent,
  type TrialStarted,
} from './events.js';
export { canonicalJson, datasetHash } from './hash.js';
export { type ConsoleReporterOptions, consoleReporter } from './reporters/console.js';
export { jsonl, type LineSink } from './reporters/jsonl.js';
export { defineEval, type Run, type RunOptions, runEval, startRun } from './run.js';
export { type Interval, type Rate, type RateDifference, rateDifference, wilson } from './stats.js';
export type * from './types.js';
export { VERSION } from './version.js';
