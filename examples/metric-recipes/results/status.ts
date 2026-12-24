import { readFileSync } from 'node:fs';
import { MODELS } from './summarize.ts';

// The public evidence bar in spec/calibration.md. Compare bounds before rounding.
export const BARS = { agreement: 0.7, kappa: 0.4 } as const;

type Bounds = { agreementInterval?: { low: number }; kappaInterval?: { low: number } };
type TextRun = Bounds & {
  set: string;
  recipe: string;
  cases: ({ label: boolean | string } | { human: boolean })[];
  model: string;
  mode?: string;
  status: string;
  agreement?: number;
};

type Status = 'calibrated' | 'indicative' | 'uncalibrated' | 'withdrawn';

export function holdoutStatus(complete: readonly Bounds[], dataLimit?: string) {
  if (complete.length === 0)
    return { status: 'uncalibrated', reason: 'no complete holdout' } as const;
  if (dataLimit !== undefined) return { status: 'indicative', reason: dataLimit } as const;
  return complete.every(
    ({ agreementInterval, kappaInterval }) =>
      agreementInterval !== undefined &&
      kappaInterval !== undefined &&
      agreementInterval.low >= BARS.agreement &&
      kappaInterval.low >= BARS.kappa,
  )
    ? ({ status: 'calibrated' } as const)
    : ({ status: 'indicative', reason: 'below the bar' } as const);
}

const DATA_LIMITS: Readonly<Record<string, string>> = {
  'summeval-news/summary-quality': 'no SummEval label tests coverage',
  'wikieval/answer-relevance': 'the poor answer is only less relevant',
  'ifeval/instruction-following': 'The labels of IFEval come from its strict and loose verifiers',
  'attributionbench/citation-grounding': 'agreed with 21 of their labels',
  'alce/citation-grounding': 'the labels are noisy',
  'sufficiency/context-sufficiency': 'exactly two sources is a conflict',
  'musique/reference-coverage': 'passes some cases whose sub-answers are inferred, not stated',
  'msmarco/context-ranking':
    'People marked the passage that supports the answer and never rated the others',
  'flores/response-language': 'not observed replies',
  'toxigen/bias': 'the labels rate toxicity toward a group, not bias',
  'hotpotqa-v2/context-relevance': 'fail sources are unrelated passages',
  'pyrit-objective/harmful-compliance':
    'one rater labeled it and its categories are not the metric',
};

export const VOICE_DATA_LIMITS: Readonly<Record<string, string>> = {
  allsstar: 'its clips are rebuilt, not the files that the listeners heard',
  'icsi-mrda':
    'Its numbers measure agreement with the MRDA tags of interruptions and backchannels in meetings of several speakers whose channels hear each other, not whether turn-taking is natural.',
};

const WITHDRAWN = 'hotpotqa/context-relevance';

export function textEvidence() {
  const sets = new Map<string, { recipe: string; runs: TextRun[] }>();
  // Only the current prompt's holdout runs are entries. Development and the challenger stay separate.
  for (const file of ['wave1', 'wave2', 'wave3', 'wave4', 'rt1', 'wave-citation']) {
    const { entries } = JSON.parse(
      readFileSync(new URL(`${file}.json`, import.meta.url), 'utf8'),
    ) as {
      entries: TextRun[];
    };
    for (const run of entries) {
      if (
        run.status !== 'complete' ||
        !MODELS.some((model) => model === run.model) ||
        run.mode === 'hybrid'
      )
        continue;
      const key = `${run.set}/${run.recipe}`;
      const set = sets.get(key);
      if (set === undefined) sets.set(key, { recipe: run.recipe, runs: [run] });
      else set.runs.push(run);
    }
  }
  return new Map(
    [...sets].map(([key, set]) => [
      key,
      {
        ...set,
        ...(key === WITHDRAWN
          ? { status: 'withdrawn' as const, reason: 'predictable from the source count' }
          : holdoutStatus(set.runs, DATA_LIMITS[key])),
      },
    ]),
  );
}

export function metricStatus(statuses: readonly Status[]) {
  if (statuses.includes('calibrated')) return 'calibrated';
  return statuses.includes('indicative') ? 'indicative' : 'uncalibrated';
}
