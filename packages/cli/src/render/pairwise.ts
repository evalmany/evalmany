import { percent } from '@trialkit/core/util';
import type { PairwiseSummary } from '../read/types.js';

export const PAIRWISE_NOTE =
  'Win rate (candidate share) is (candidate wins + half of ties) / trials. The 95% Wilson interval applies to the not-worse rate (candidate wins + ties) / trials, not to the win rate. Repeated trials can be correlated.';

export const PAIRWISE_HEADERS = [
  'Candidate',
  'Baseline',
  'Tie',
  'Trials',
  'Win rate (candidate share)',
  'Not-worse rate (95% Wilson CI)',
  'Order flips / reported',
];

export function pairwiseCells(result: PairwiseSummary): string[] {
  const {
    candidate,
    baseline,
    tie,
    candidateShare,
    notWorseRate,
    notWorseInterval,
    orderFlips,
    orderReported,
  } = result;
  return [
    String(candidate),
    String(baseline),
    String(tie),
    String(result.n),
    percent(candidateShare),
    `${percent(notWorseRate)} (${percent(notWorseInterval.low)}–${percent(notWorseInterval.high)})`,
    `${orderFlips} / ${orderReported}`,
  ];
}
