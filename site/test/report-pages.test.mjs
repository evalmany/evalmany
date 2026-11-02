import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { REPORTS } from '../../scripts/reports.mjs';
import { generate } from '../scripts/generate.mjs';
import { applyEdits } from '../scripts/markdown.mjs';
import { BASE } from '../scripts/repo.mjs';
import {
  blockEdits,
  HISTORY_PAGE,
  publishReport,
  publishReports,
  reportFrame,
  reportUrl,
  withBackLink,
} from '../scripts/report-pages.mjs';

const names = Object.keys(REPORTS);

/** Runs `use` with a temporary folder, and removes the folder. */
function inTempDir(use) {
  const dir = mkdtempSync(join(tmpdir(), 'trialkit-site-'));
  try {
    return use(dir);
  } finally {
    rmSync(dir, { recursive: true });
  }
}

/** The pages of this repository: `{ paths, pages }`, where `pages` maps a path to its text. */
function pagesOfRepository() {
  return inTempDir((dir) => {
    const out = join(dir, 'docs');
    const paths = generate({ out, landing: join(dir, 'landing.json') });
    return {
      paths,
      pages: new Map(paths.map((path) => [path, readFileSync(join(out, path), 'utf8')])),
    };
  });
}

/** The reports that a page shows in a frame, in order. */
const framedReports = (text) =>
  [...text.matchAll(/<iframe class="report-frame" src="([^"]+)"/g)].map(([, src]) => src);

test('the HTML report of a history is one file with a link back to the docs', () => {
  inTempDir((out) => {
    publishReport('support-triage', out);
    const html = readFileSync(join(out, 'support-triage.html'), 'utf8');
    assert.ok(html.startsWith('<!doctype html>'));
    assert.match(html, /<h1>trialkit report<\/h1>/);
    assert.match(
      html,
      /<body>\n<p style="[^"]*"><a href="\/trialkit\/guide\/history-and-reports\/" target="_top">/,
    );
    // Self-contained: it needs no script and no other file.
    assert.doesNotMatch(html, /<script|https?:\/\/|\ssrc=/);
  });
});

test('each report has an HTML file, and every frame of a page points to one of them', () => {
  const { pages } = pagesOfRepository();
  const framed = new Set([...pages.values()].flatMap(framedReports));
  inTempDir((out) => {
    assert.deepEqual(publishReports(out), names);
    for (const name of names) {
      assert.ok(existsSync(join(out, `${name}.html`)), `${name} has a report file`);
      assert.ok(framed.has(reportUrl(name)), `a page shows the report ${name}`);
    }
    for (const src of framed) {
      const name = src.replace(`${BASE}/reports/`, '').replace(/\.html$/, '');
      assert.ok(existsSync(join(out, `${name}.html`)), `${src} is a file of the site`);
    }
  });
});

test('the report pages link back to a page that the site makes', () => {
  const { paths } = pagesOfRepository();
  assert.ok(paths.includes(`${HISTORY_PAGE}.md`), `${HISTORY_PAGE} is a page`);
  assert.match(withBackLink('<body>\n<main>\n'), new RegExp(`href="${BASE}/${HISTORY_PAGE}/"`));
});

test('the page "History and reports" shows each report, and so does the page of its example', () => {
  const { pages } = pagesOfRepository();
  const shown = framedReports(pages.get(`${HISTORY_PAGE}.md`));
  assert.deepEqual(shown.sort(), names.map(reportUrl).sort());
  for (const [name, { history }] of Object.entries(REPORTS)) {
    // The example that holds a history shows its report: `examples/<example>/<history folder>`.
    const example = history.split('/')[1];
    const page = pages.get(`examples/${example}.md`);
    assert.ok(framedReports(page).includes(reportUrl(name)), `examples/${example} shows ${name}`);
  }
});

test('a block gets a box around its text and a frame after it, and nothing else changes', () => {
  const source = [
    '# Title',
    '',
    '<!-- report:start support-triage -->',
    'content',
    '<!-- report:end -->',
    '',
    'After.',
    '',
  ].join('\n');
  const page = applyEdits(source, blockEdits(source, 'doc.md'));
  const frame = reportFrame('support-triage');
  assert.equal(
    page,
    `# Title\n\n<!-- report:start support-triage -->\n<div class="report-text">\ncontent\n</div>\n<!-- report:end -->\n\n${frame}\n\n\nAfter.\n`,
  );
  assert.match(frame, /\[Open it on its own page\]\(\/trialkit\/reports\/support-triage\.html\)/);
  assert.match(
    frame,
    /<iframe class="report-frame" src="\/trialkit\/reports\/support-triage\.html" title="[^"]+" loading="lazy" sandbox="[^"]+"><\/iframe>/,
  );
});

test('a report without one body line cannot get a link back', () => {
  assert.throws(() => withBackLink('<html></html>'), /no single "<body>" line/);
  assert.throws(() => withBackLink('<body>\n<body>\n'), /no single "<body>" line/);
});
