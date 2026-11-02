import { describeValue } from '@trialkit/core/util';
import { renderHtml } from './html.js';
import { renderMarkdown } from './markdown.js';
import type { HistorySummary, Trials } from './types.js';

/**
 * Writes a summary as one self-contained HTML page (the default) or as GitHub-flavored Markdown,
 * for `$GITHUB_STEP_SUMMARY` or a pull request comment. With `trials` (see `readTrials`), the HTML
 * page has a page for each run, with its cases and their trials; Markdown ignores them. JSON is
 * `JSON.stringify(summary)`.
 */
export function renderReport(
  summary: HistorySummary,
  format: 'html' | 'markdown' = 'html',
  trials?: Trials,
): string {
  if (format === 'html') return renderHtml(summary, trials);
  if (format === 'markdown') return renderMarkdown(summary);
  throw new RangeError(
    `renderReport: format must be "html" or "markdown", got ${describeValue(format)}`,
  );
}
