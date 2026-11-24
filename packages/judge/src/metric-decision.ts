import type { DecisionClient, EvalCase, Scorer } from '@trialkit/core';
import { canonicalJson, misuseError, sha256Hex } from '@trialkit/core/util';
import { decisionJudge } from './decision.js';
import { labelsForCase, type ResolvedClassifier } from './engine.js';
import { EVIDENCE_RULE, evidenceMisuse, readEvidence } from './evidence.js';
import { metricDecisionSets } from './metric-decisions.js';
import type { EvidenceField, JudgeTemplate } from './template.js';

interface MetricDecisionOptions {
  template: JudgeTemplate;
  fields: readonly EvidenceField[];
  name: string;
  client: DecisionClient;
  rubric: string;
  classifier: ResolvedClassifier | undefined;
  expectedLabels: ((expected: unknown) => string | readonly string[] | undefined) | undefined;
  pick: ((evalCase: EvalCase<unknown, unknown>, output: unknown) => unknown) | undefined;
}

const JSON_FIELDS: Partial<Record<EvidenceField, true>> = {
  sources: true,
  tools: true,
  conversation: true,
  target: true,
  mcp: true,
  spans: true,
};

/** Adapts the metric's evidence and label rules to the shared decision scorer. */
export function metricDecision(options: MetricDecisionOptions): Scorer<unknown, unknown, unknown> {
  const { template, fields, name, client, rubric, classifier, expectedLabels, pick } = options;
  const version = `${template.id}@${template.version}`;
  const prefix = `metricJudge: ${version}`;
  const set = Object.hasOwn(metricDecisionSets, version) ? metricDecisionSets[version] : undefined;
  if (set === undefined) throw new TypeError(`${prefix}: no built-in decision question set`);
  if (canonicalJson(template) !== set.templateCanonical) {
    throw new TypeError(`${prefix}: decision questions require the unchanged built-in template`);
  }
  const decision = decisionJudge({
    client,
    name,
    version,
    questions: set.questions,
    threshold: set.threshold,
    state(evalCase, output, spans) {
      if (pick !== undefined && fields.includes('reference') && evalCase.expected == null) {
        throw misuseError(
          `${prefix}: evidence.reference needs an expected value for case ${evalCase.id}, got undefined`,
        );
      }
      const read = readEvidence(
        fields,
        pick === undefined ? output : pick(evalCase, output),
        spans,
        prefix,
      );
      if ('problem' in read) throw evidenceMisuse(prefix, read.problem, evalCase.id);
      return {
        ...Object.fromEntries(
          Object.entries(read.vars).map(([field, value]) => [
            field,
            Object.hasOwn(JSON_FIELDS, field) ? JSON.parse(value) : value,
          ]),
        ),
        rubric,
      };
    },
  });
  const settings = {
    evidence: EVIDENCE_RULE,
    rubric,
    threshold: set.threshold,
    strict: false,
    decisionSetVersion: set.version,
    decisionSetHash: set.hash,
    templateHash: set.templateHash,
    ...(classifier && {
      choices: Object.fromEntries(classifier.scores),
      ...(classifier.expectedLabels
        ? { expectedLabels: true }
        : { passByLabel: classifier.passByLabel }),
    }),
  };
  let identity: Promise<string> | undefined;
  return {
    name,
    version,
    async score(args) {
      const expected =
        expectedLabels === undefined
          ? undefined
          : labelsForCase(prefix, classifier as ResolvedClassifier, expectedLabels, args.evalCase);
      identity ??= sha256Hex(canonicalJson(settings)).then((digest) => `sha256:${digest}`);
      const settingsHash = await identity;
      const result = await decision.score(args);
      const data = result.data as {
        questions: { probabilities: Record<string, number> }[];
        judge: Record<string, unknown>;
        confidence: number;
      };
      const judge = {
        ...data.judge,
        evidence: EVIDENCE_RULE,
        template: version,
        decisionSetVersion: set.version,
        decisionSetHash: set.hash,
        settingsHash,
      };
      if (classifier === undefined) return { ...result, data: { ...data, judge } };
      const probabilities = data.questions[0]?.probabilities as Record<string, number>;
      const label = Object.keys(probabilities)
        .sort()
        .reduce((best, candidate) =>
          (probabilities[candidate] as number) > (probabilities[best] as number) ? candidate : best,
        );
      const pass =
        expected === undefined
          ? ((classifier.passByLabel as Readonly<Record<string, boolean>>)[label] as boolean)
          : expected.includes(label);
      return {
        ...result,
        value: classifier.scores.get(label) as number,
        pass,
        reason: (result.reason ?? '').replace(
          /Decision score: (pass|fail)\.$/,
          `Decision label: ${pass ? 'pass' : 'fail'}.`,
        ),
        data: {
          ...data,
          judge,
          label,
          ...(expected !== undefined && { expectedLabels: expected }),
        },
      };
    },
  };
}
