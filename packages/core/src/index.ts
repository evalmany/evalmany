export {
  type AudioEmbeddingClient,
  type AudioEmbeddingReply,
  fromAudioEmbeddingFunction,
  fromTranscriptionFunction,
  type Pcm16,
  type SpeechSegment,
  type TranscriptionClient,
  type TranscriptionReply,
} from './audio-model.js';
export { type CaseRowsOptions, casesFromRows } from './cases.js';
export { type MeanOptions, mean, type RateOptions, rate, tag } from './checks.js';
export { forConfigs } from './configs.js';
export {
  type DecisionAnswer,
  type DecisionClient,
  type DecisionQuestion,
  type DecisionReply,
  type DecisionRequest,
  fromDecisionFunction,
  type JsonValue,
} from './decision.js';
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
export {
  fromFunction,
  type ModelClient,
  type ModelMessage,
  type ModelReply,
  type ModelRequest,
} from './model.js';
export type { RunOptions, StartRunOptions } from './options.js';
export { omitPassingOutputs, type Redact, type RedactionRecord } from './redaction.js';
export { type ConsoleReporterOptions, consoleReporter } from './reporters/console.js';
export { jsonlSink, type LineSink } from './reporters/jsonl.js';
export { defineEval, runEval } from './run.js';
export {
  type ModelCall,
  modelCallsOf,
  type Span,
  type SpanAttributes,
  type ToolCall,
  toolCallsOf,
} from './spans.js';
export {
  type Interval,
  passAtK,
  passHatK,
  passRates,
  type Rate,
  type RateDifference,
  rateDifference,
  wilson,
} from './stats.js';
export { fromStream } from './stream.js';
export type {
  Attachment,
  CaseOutcome,
  CasePredicate,
  CaseResult,
  CheckOutcome,
  CheckResult,
  Dataset,
  ErrorInfo,
  EvalCase,
  EvalDefinition,
  Metadata,
  RunResult,
  RunSummary,
  SampleOptions,
  Score,
  ScoreArgs,
  Scorer,
  ScoreValue,
  SetCheck,
  Task,
  TokenUsage,
  TrialContext,
  TrialOutcome,
  TrialPolicy,
  TrialResult,
  UsageBy,
  UsageInput,
  Verdict,
} from './types.js';
export { withUsage } from './with-usage.js';
