import { describeValue } from '@trialkit/core/util';
import { renderHtml } from './html.js';
import { renderMarkdown } from './markdown.js';
import type { HistorySummary } from './types.js';

/**
 * Writes a summary as one self-contained HTML page (the default) or as GitHub-flavored Markdown,
 * for `$GITHUB_STEP_SUMMARY` or a pull request comment. JSON is `JSON.stringify(summary)`.
 */
export function renderReport(
  summary: HistorySummary,
  format: 'html' | 'markdown' = 'html',
): string {
  if (format === 'html') return renderHtml(summary);
  if (format === 'markdown') return renderMarkdown(summary);
  throw new RangeError(
    `renderReport: format must be "html" or "markdown", got ${describeValue(format)}`,
  );
}
