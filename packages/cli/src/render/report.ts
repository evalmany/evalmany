import { describeValue } from '@evalmany/core/util';
import type { HistorySummary } from '../model/types.js';
import type { TrialRecordsByRun } from '../read/types.js';
import { renderHtml } from './html.js';
import { renderMarkdown } from './markdown.js';

/**
 * Writes a summary as one self-contained HTML page (the default) or as GitHub-flavored Markdown.
 * With `trials` (see `readTrials`), HTML shows each run's cases and trials, and both formats show
 * recorded spans and logs. JSON is `JSON.stringify(summary)`.
 */
export function renderReport(
  summary: HistorySummary,
  format: 'html' | 'markdown' = 'html',
  trials?: TrialRecordsByRun,
): string {
  if (format === 'html') return renderHtml(summary, trials);
  if (format === 'markdown') return renderMarkdown(summary, trials);
  throw new RangeError(
    `renderReport: format must be "html" or "markdown", got ${describeValue(format)}`,
  );
}
