import type { DecisionClient, Scorer } from '@evalmany/core';
import { canonicalJson, sha256Hex } from '@evalmany/core/util';
import { decisionReason, gradeDecisionRows, prepareDecision } from './decision.js';
import { labelsForCase, type ResolvedClassifier } from './engine.js';
import { decisionState, EVIDENCE_RULE, type prepareEvidence } from './evidence.js';
import { metricDecisionSets } from './metric-decisions.js';
import type { JudgeTemplate } from './template.js';

interface MetricDecisionOptions {
  template: JudgeTemplate;
  name: string;
  client: DecisionClient;
  rubric: string;
  select: ReturnType<typeof prepareEvidence>;
  threshold: number | undefined;
}

interface PreparedMetricDecision {
  decision: ReturnType<typeof prepareDecision>;
  set: (typeof metricDecisionSets)[string];
  prefix: string;
  rubric: string;
}

/** Check the built-in set and shared decision options before any application pass rule runs. */
export function prepareMetricDecision(options: MetricDecisionOptions): PreparedMetricDecision {
  const { template, name, client, rubric, select, threshold } = options;
  const version = `${template.id}@${template.version}`;
  const prefix = `metricJudge: ${version}`;
  const set = Object.hasOwn(metricDecisionSets, version) ? metricDecisionSets[version] : undefined;
  if (set === undefined) throw new TypeError(`${prefix}: no built-in decision question set`);
  if (canonicalJson(template) !== set.templateCanonical) {
    throw new TypeError(`${prefix}: decision questions require the unchanged built-in template`);
  }
  const decision = prepareDecision(
    {
      decisions: client,
      name,
      version,
      questions: set.questions,
      threshold,
      state(evalCase, output, spans) {
        return decisionState(select(evalCase, output, spans), rubric);
      },
    },
    template.evidence?.includes('mcp'),
  );
  return { decision, set, prefix, rubric };
}

/** Assemble the metric score directly from its checked decision rows. */
export function metricDecision(
  { decision, set, prefix, rubric }: PreparedMetricDecision,
  classifier: ResolvedClassifier | undefined,
  expectedLabels: ((expected: unknown) => string | readonly string[] | undefined) | undefined,
): Scorer<unknown, unknown, unknown> {
  const { name, version, run, threshold } = decision;
  const settings = {
    evidence: EVIDENCE_RULE,
    rubric,
    ...(classifier === undefined && { threshold }),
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
      const { rows, confidence, model, replyModel, questionsHash } = await run(args);
      args.ctx.signal.throwIfAborted();
      let label: string | undefined;
      let value: number;
      let pass: boolean;
      if (classifier === undefined) {
        ({ value, pass } = gradeDecisionRows(rows, false, threshold));
      } else {
        const probabilities = rows[0]?.probabilities as Record<string, number>;
        label = Object.keys(probabilities)
          .sort()
          .reduce((best, candidate) =>
            (probabilities[candidate] as number) > (probabilities[best] as number)
              ? candidate
              : best,
          );
        value = classifier.scores.get(label) as number;
        pass =
          expected === undefined
            ? ((classifier.passByLabel as Readonly<Record<string, boolean>>)[label] as boolean)
            : expected.includes(label);
      }
      return {
        value,
        pass,
        reason: decisionReason(rows, label === undefined ? 'score' : 'label', pass),
        data: {
          questions: rows,
          confidence,
          ...(classifier === undefined && { threshold }),
          judge: {
            template: version,
            model,
            replyModel,
            promptHash: questionsHash,
            questionsHash,
            settingsHash,
            promptSource: 'built-in',
            evidence: EVIDENCE_RULE,
            decisionSetVersion: set.version,
            decisionSetHash: set.hash,
          },
          ...(label !== undefined && { label }),
          ...(expected !== undefined && { expectedLabels: expected }),
        },
      };
    },
  };
}
