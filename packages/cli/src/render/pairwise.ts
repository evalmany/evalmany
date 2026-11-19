import { percent } from '@trialkit/core/internal';
import type { PairwiseSummary } from '../read/types.js';

export const PAIRWISE_NOTE =
  'The win rate (candidate share) counts a tie as half a win. The not-worse rate includes only verdicts with recorded agreement between orders. Nominal 95% score intervals use at most one effective observation per case; coverage is approximate and not guaranteed.';

export const PAIRWISE_HEADERS = [
  'Candidate',
  'Baseline',
  'Tie',
  'Trials',
  'Win rate (95% CI)',
  'Not worse, orders agreed (95% CI)',
  'Order flips / reported (95% CI)',
];

export function pairwiseCells(result: PairwiseSummary): string[] {
  const {
    candidate,
    baseline,
    tie,
    candidateShare,
    candidateShareInterval,
    notWorseRate,
    notWorseInterval,
    orderFlips,
    orderReported,
    orderFlipRate,
    orderFlipInterval,
  } = result;
  const flipRate = orderFlipRate === null ? '' : `: ${rateText(orderFlipRate, orderFlipInterval)}`;
  return [
    String(candidate),
    String(baseline),
    String(tie),
    String(result.n),
    rateText(candidateShare, candidateShareInterval),
    notWorseRate === null ? '–' : rateText(notWorseRate, notWorseInterval),
    `${orderFlips} / ${orderReported}${flipRate}`,
  ];
}

/** `57.5% (45.1–69.0%)`: a rate and its 95% interval. */
function rateText(rate: number, { low, high }: { low: number; high: number }): string {
  return `${percent(rate)} (${percent(low)}–${percent(high)})`;
}
