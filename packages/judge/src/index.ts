// Re-export peer types so apps can emit declarations for judges, reports, projections and
// simulation tasks without a direct link to core (otherwise TS2883).
export type { Interval, Scorer, Span, TrialContext } from '@trialkit/core';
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
  type ExportLabelsOptions,
  exportLabels,
  type LabelExport,
  type LabelFile,
} from './label-file.js';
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
export { type RefineAttackOptions, refineAttack } from './refine-attack.js';
export { type SimulateAttackerOptions, simulateAttacker } from './simulate-attacker.js';
export { type SimulateUserOptions, simulateUser } from './simulate-user.js';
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
  classifierContextV1,
  classifierMatchesV1,
  classifierMatchV1,
  classifierV1,
  conversationStepsV1,
  dagChoiceV1,
  dagVerdictV1,
  preferenceV1,
  rubricContextV1,
  rubricV1,
  stepsV1,
  trajectoryV1,
} from './templates.js';
