// A judge's type names `Scorer` from core, which is a peer, `ToolDecision` names `Span` and
// `CalibrationReport` names `Interval`. The re-export lets an app that does not list core still
// emit declarations for a judge, a decision or a report that it exports (otherwise TS2883).
export type { Interval, Scorer, Span } from '@trialkit/core';
export {
  type CalibrateOptions,
  type CalibrationError,
  type CalibrationReport,
  type CalibrationResult,
  calibrate,
  type Disagreement,
  type JudgeIdentity,
  type LabeledOutput,
  type Stability,
  type StabilityError,
  type UnstableCase,
} from './calibrate.js';
export type { Conversation, ConversationTurn } from './conversation.js';
export {
  type ConversationDagJudgeOptions,
  conversationDagJudge,
  type DagJudgeOptions,
  type DagJudgmentNode,
  type DagNode,
  type DagPathEntry,
  type DagTaskNode,
  type DagTurnWindow,
  type DagVerdictNode,
  dagJudge,
} from './dag.js';
export {
  type DecisionJudgeOptions,
  type DecisionJudgeQuestion,
  decisionJudge,
} from './decision.js';
export {
  type ClassifierJudgeOptions,
  classifierJudge,
  type JudgeOptions,
  rubricJudge,
  type TrajectoryJudgeOptions,
  trajectoryJudge,
} from './judge.js';
export {
  type McpCall,
  type McpEvidence,
  type McpPrompt,
  type McpPromptArgument,
  type McpResource,
  type McpServer,
  type McpSpanValues,
  mcpEvidence,
  mcpEvidenceOf,
} from './mcp.js';
export { type MetricJudgeOptions, metricJudge } from './metric.js';
export type { HybridOptions } from './metric-hybrid.js';
export {
  type PairwiseEvidence,
  type PairwiseJudgeOptions,
  type PairwiseLabel,
  pairwiseJudge,
} from './pairwise.js';
export {
  type ReferencedRetrievalTurn,
  type References,
  type RetrievalTurn,
  retrievalTurns,
  type ToolDecision,
  toolDecisions,
} from './projection.js';
export {
  type ConversationStepsJudgeOptions,
  conversationStepsJudge,
  type StepsJudgeOptions,
  type StepsOptions,
  stepsJudge,
} from './steps.js';
export { type GenerateStepsOptions, generateSteps } from './steps-generation.js';
export type { ScoreBand } from './steps-options.js';
export {
  type JudgeTemplate,
  loadTemplate,
  type Metric,
  type PromptText,
  type TemplateOutput,
  type Tool,
} from './template.js';
export {
  classifierV1,
  classifierV2,
  conversationStepsV1,
  dagChoiceV1,
  dagVerdictV1,
  preferenceV1,
  rubricV1,
  rubricV2,
  stepsV1,
  trajectoryV1,
} from './templates.js';
