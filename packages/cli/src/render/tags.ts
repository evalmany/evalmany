import { evalText, rateText, timeText } from '../format.js';
import { coverageText } from '../model/sampling.js';
import type { TagReport, TagSeries } from '../model/tags.js';
import { type Block, writeMarkdown, writeText } from './document.js';

const FAIL_NOTE = 'Fail rate: the share of decided cases that failed.';
const TRIAL_NOTE = ' Trial fail rate: the share of counted trials that failed.';

/** The tag report as text or GitHub-flavored Markdown (`spec/cli.md#tag-report`). */
export function renderTags(report: TagReport, format: 'text' | 'markdown'): string {
  const trialColumn = (series: TagSeries) => series.tags.some((row) => row.trialFailRate !== null);
  const blocks: Block[] = [
    { type: 'heading', level: 1, text: `Tags starting with ${JSON.stringify(report.prefix)}` },
    ...report.series.flatMap((series): Block[] => {
      const trials = trialColumn(series);
      return [
        { type: 'heading', level: 2, text: evalText(series.eval, series.key) },
        {
          type: 'paragraph',
          text: `Latest completed run: ${timeText(series.time)} UTC, ${series.runId}${series.coverage ? ` · ${coverageText(series.coverage)}` : ''}`,
        },
        {
          type: 'table',
          header: [
            'Tag',
            'Cases',
            'Decided',
            'Errors',
            'Pass rate (95% CI)',
            'Fail rate (95% CI)',
            ...(trials ? ['Trial fail rate (95% CI)'] : []),
          ],
          align: [
            'left',
            'right',
            'right',
            'right',
            'right',
            'right',
            ...(trials ? ['right' as const] : []),
          ],
          rows: series.tags.map((row) => [
            row.tag,
            String(row.cases),
            String(row.decided),
            String(row.errors),
            rateText(row.passRate),
            rateText(row.failRate),
            ...(trials ? [rateText(row.trialFailRate)] : []),
          ]),
        },
      ];
    }),
    { type: 'paragraph', text: FAIL_NOTE + (report.series.some(trialColumn) ? TRIAL_NOTE : '') },
  ];
  return format === 'text' ? writeText(blocks) : writeMarkdown(blocks);
}
