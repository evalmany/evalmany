import type { Comparison } from 'evalmany';

/** The comparison and whether the page may show its gate verdict. */
export interface StudioComparison {
  comparison: Comparison;
  /** Cases that ran with the same input and passed or failed on both sides. */
  compared: number;
  /** All cases of the eval, not only the selection. */
  total: number;
  /** True only for the complete, unchanged dataset with matching recorded hashes. */
  verdict: boolean;
}
