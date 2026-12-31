import type { EvalCase, ModelClient, Scorer, TrialContext } from '@evalmany/core';
import { optionNames, rejectUnknownKeys } from '@evalmany/core/internal';
import {
  askJudge,
  checkFunction,
  checkModel,
  checkName,
  choicesText,
  type JudgeSetup,
  judgeRecorder,
  resolvePassByLabel,
  rubricText,
} from './engine.js';
import {
  anyText,
  EVIDENCE_RULE,
  evidenceMisuse,
  isObject,
  type Loose,
  nonblankText,
  type Problem,
} from './evidence.js';
import { temperatureOption } from './options.js';
import { parseChoice } from './reply.js';
import { renderTemplate } from './template.js';
import { preferenceV1 } from './templates.js';

const JUDGE = 'pairwiseJudge';

/** The side that a comparison prefers: the candidate, the baseline, or neither. */
export type PairwiseLabel = 'candidate' | 'baseline' | 'tie';

/** What a pairwise judge compares: two responses to one request. */
export interface PairwiseEvidence {
  /** What the user asked. A nonblank string. */
  request: string;
  /** The response to compare with, for example the reply of the current version. Blank is valid. */
  baseline: string;
  /** The response under test. Blank is valid. */
  candidate: string;
}

export interface PairwiseJudgeOptions {
  /** The model that judges. Each score records its `id`. */
  model: ModelClient;
  /**
   * What "better" means, in plain words. Required and nonblank. It goes into the system prompt, so
   * a change shows in `promptHash`.
   */
  rubric: string;
  /** The name of the scorer. Scorer names within one eval must differ. Default: `preference`. */
  name?: string | undefined;
  /** A number from 0 to 2. Default: none, so the request has no `temperature`. */
  temperature?: number | undefined;
  /**
   * Whether a label passes. It is a pure rule, asked once for each label when the judge is made,
   * after every other check. Default: the candidate is not worse, so `candidate` and `tie` pass.
   */
  passLabel?: ((label: PairwiseLabel) => boolean) | undefined;
}

/** The side that response A shows in a call. */
type Side = 'baseline' | 'candidate';

/** One call: the side that response A showed, and the label and the reason of the reply. */
interface Order {
  a: Side;
  label: string;
  reason: string;
}

/** The score of the candidate for each label, in the order that the pass rule is asked. */
const SIDE_SCORES = new Map<PairwiseLabel, number>([
  ['candidate', 1],
  ['baseline', 0],
  ['tie', 0.5],
]);

/** The evidence of a case, as the implementation reads it. */
type Picker = (evalCase: EvalCase<unknown, unknown>, output: unknown) => unknown;

const OPTIONS = optionNames<PairwiseJudgeOptions & { evidence?: Picker | undefined }>({
  model: true,
  rubric: true,
  name: true,
  temperature: true,
  passLabel: true,
  evidence: true,
});

/**
 * A scorer that asks a model which of two responses to one request better meets a rubric. It asks
 * twice, the baseline as response A and then the candidate, so that the position of a response
 * cannot decide. When both calls prefer the same side, that side is the label; otherwise the label
 * is `tie`, and `data.orderConsistent` is false. The value is 1 for `candidate`, 0 for `baseline`
 * and 0.5 for `tie`, and by default the candidate passes when it is not worse. The score has
 * `version` `preference@1`, the template that both calls use, and records both replies in
 * `data.orders` and the judge in `data.judge`.
 *
 * Without `evidence`, the output is the evidence, for example the argument of `score` in a test.
 * With it, the function gets the case and the output of the task. Evidence that is not an object, a
 * `request` that is not a nonblank string and a side that is not a string end the trial in `error`
 * before the first call. A failed call or a reply that is not exactly the template's JSON ends the
 * trial in `error` too, with no second call after a failed first one, and never in `pass` or
 * `fail`. The usage of each reply counts.
 */
export function pairwiseJudge(
  // `evidence?: undefined` keeps a call with a picker out of this overload, as for `metricJudge`.
  options: PairwiseJudgeOptions & { evidence?: undefined },
): Scorer<unknown, Loose<PairwiseEvidence>, unknown>;
export function pairwiseJudge<I, O, E>(
  options: PairwiseJudgeOptions & {
    /**
     * The evidence of a case, picked from the case and the output of the task. A picker that
     * throws is a quality `fail`, as for the other judges.
     */
    evidence: (evalCase: EvalCase<I, E>, output: O) => Loose<PairwiseEvidence>;
  },
): Scorer<I, O, E>;
export function pairwiseJudge(
  options: PairwiseJudgeOptions & { evidence?: Picker | undefined },
): Scorer<unknown, unknown, unknown> {
  rejectUnknownKeys(JUDGE, options, OPTIONS);
  const { name, model, temperature, passLabel, evidence: pick } = options;
  checkName(JUDGE, name);
  checkModel(JUDGE, model);
  checkFunction(JUDGE, 'evidence', pick);
  checkFunction(JUDGE, 'passLabel', passLabel);
  temperatureOption(JUDGE, temperature);
  const rubric = rubricText(JUDGE, options.rubric);
  const template = preferenceV1;
  const labels = new Map(Object.entries(template.choices ?? {}));
  // The pass rule is code of the caller, so it runs after every check that needs none of it.
  const passByLabel = resolvePassByLabel(JUDGE, SIDE_SCORES, passLabel);
  const setup: JudgeSetup = {
    template,
    promptSource: 'built-in',
    model,
    temperature,
    evidenceRule: EVIDENCE_RULE,
    classifier: { scores: SIDE_SCORES, passByLabel },
  };
  const recordOf = judgeRecorder(setup);
  const version = `${template.id}@${template.version}`;
  const fixed = { rubric, choices: choicesText(labels) };

  /** One call, with `a` as response A: the order that it records, its system prompt and model. */
  async function ask(a: Side, evidence: PairwiseEvidence, ctx: TrialContext) {
    const { request, baseline, candidate } = evidence;
    const [responseA, responseB] = a === 'baseline' ? [baseline, candidate] : [candidate, baseline];
    const prompt = renderTemplate(template, { ...fixed, request, responseA, responseB });
    const reply = await askJudge(setup, prompt, ctx);
    const { label, reason } = parseChoice(reply, labels);
    const order: Order = { a, label, reason };
    return { order, system: prompt.system, replyModel: reply.model };
  }

  return {
    name: name ?? template.id,
    version: `${version}:reply`,
    async score({ evalCase, output, ctx }) {
      const read = readPair(pick === undefined ? output : pick(evalCase, output));
      if ('place' in read) throw evidenceMisuse(`${JUDGE}: ${version}`, read, evalCase.id);
      // In turn: a failed first call ends the trial before the second.
      const first = await ask('baseline', read, ctx);
      const second = await ask('candidate', read, ctx);
      const orders = [first.order, second.order];
      const side = sideOf(first.order);
      const consistent = side === sideOf(second.order);
      const label = consistent ? side : 'tie';
      const summary = consistent ? `${label} in both orders.` : 'tie: the orders disagree.';
      const told = orders.map((order) => `A = ${order.a}: ${order.label}. ${order.reason}`);
      // Both calls send the same system prompt; the first reply names the model.
      const judge = await recordOf(first.system, first.replyModel);
      ctx.signal.throwIfAborted();
      return {
        value: SIDE_SCORES.get(label) as number,
        pass: passByLabel[label],
        reason: [summary, ...told].join(' '),
        data: {
          label,
          orderConsistent: consistent,
          orderFlipRate: Number(!consistent),
          orders,
          judge,
        },
      };
    },
  };
}

/** The side that the label of a call prefers, given the side that response A showed. */
function sideOf({ a, label }: Order): PairwiseLabel {
  if (label === 'tie') return 'tie';
  return (label === 'A') === (a === 'candidate') ? 'candidate' : 'baseline';
}

/** The request and the two responses, read in this order, or the first problem. */
function readPair(evidence: unknown): PairwiseEvidence | Problem {
  if (!isObject(evidence)) return { place: 'the evidence', rule: 'an object', value: evidence };
  const request = nonblankText('evidence.request', Reflect.get(evidence, 'request'));
  if (typeof request !== 'string') return request;
  const baseline = anyText('evidence.baseline', Reflect.get(evidence, 'baseline'));
  if (typeof baseline !== 'string') return baseline;
  const candidate = anyText('evidence.candidate', Reflect.get(evidence, 'candidate'));
  if (typeof candidate !== 'string') return candidate;
  return { request, baseline, candidate };
}
