// The HTML reports of the site. `scripts/reports.mjs` (the root of the repository) writes the
// Markdown of each report into the docs, between `report:start` and `report:end` markers. The site
// shows that text as it is, and adds:
//
//   - `publishReports` makes the HTML report of each history with the built `trialkit report`, and
//     puts it in `public/reports/<name>.html`. It is one self-contained file: the page of each run
//     is in it. A link at its top leads back to the docs.
//   - `blockEdits` puts a frame with that file after each block, and a box around the text of the
//     block, so that its wide table keeps its rows on one line (see `pages.mjs`).
//
// The files are generated and git ignores them: change the history, never the copy.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBlocks, REPORTS, runReport } from '../../scripts/reports.mjs';
import { BASE, siteUrl } from './repo.mjs';

/** Where `publishReports` puts the reports. Astro copies `public/` into the site. */
const reportsDir = fileURLToPath(new URL('../public/reports/', import.meta.url));

/** The page that shows the reports. The report pages link back to it. */
export const HISTORY_PAGE = 'guide/history-and-reports';

/**
 * The address of the HTML report `name` on the site. It names the file, because the dev server of
 * Astro does not serve the `index.html` of a folder in `public/`.
 */
export const reportUrl = (name) => `${BASE}/reports/${name}.html`;

const BODY = '<body>\n';

/**
 * The HTML report with a link to the docs at the top of its body. `target="_top"` makes the link
 * leave the frame that shows the report on a docs page.
 */
export function withBackLink(html) {
  if (html.split(BODY).length !== 2) {
    throw new Error(`the report has no single "${BODY.trim()}" line to put the link after`);
  }
  const link = `<a href="${siteUrl(HISTORY_PAGE)}" target="_top">← trialkit docs: History and reports</a>`;
  const bar = `<p style="margin:0;padding:8px 24px;border-bottom:1px solid var(--border,#8884);font:14px/1.5 system-ui,sans-serif">${link}</p>\n`;
  return html.replace(BODY, () => BODY + bar);
}

/**
 * Makes the HTML report of one history and writes it to `<out>/<name>.html`. It needs the built
 * `trialkit` (`pnpm build`).
 */
export function publishReport(name, out = reportsDir) {
  const file = join(out, `${name}.html`);
  runReport(name, { format: 'html', out: file });
  writeFileSync(file, withBackLink(readFileSync(file, 'utf8')));
}

/** Makes the HTML report of each history (see `publishReport`). It returns the names. */
export function publishReports(out = reportsDir) {
  const names = Object.keys(REPORTS).filter((name) => REPORTS[name].command !== 'compare');
  for (const name of names) publishReport(name, out);
  return names;
}

/** The text that follows a block: how the HTML report is made, a link to it, and a frame with it. */
export function reportFrame(name) {
  const url = reportUrl(name);
  const { history } = REPORTS[name];
  return [
    `The same command without \`--format markdown\` writes an HTML report. The site build made the one in this frame. [Open it on its own page](${url}).`,
    '',
    `<iframe class="report-frame" src="${url}" title="The HTML report of ${history}" loading="lazy" sandbox="allow-top-navigation-by-user-activation"></iframe>`,
  ].join('\n');
}

/**
 * The edits that make the site page of each block of `source` (see `applyEdits`): a box around the
 * text of the block, and the frame of its report after the block.
 */
export function blockEdits(source, file) {
  return findBlocks(source, file).flatMap(({ name, from, to, end }) => [
    { start: from, end: from, text: '<div class="report-text">\n' },
    { start: to, end: to, text: '</div>\n' },
    ...(REPORTS[name].command === 'compare'
      ? []
      : [{ start: end, end, text: `\n\n${reportFrame(name)}\n` }]),
  ]);
}
