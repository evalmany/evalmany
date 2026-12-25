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
  publishReports,
  reportFrame,
  reportUrl,
  withBackLink,
} from '../scripts/report-pages.mjs';

/** One published report gets the detailed HTML smoke assertions below. */
const smallest = 'config-from-db';
const comparisons = Object.keys(REPORTS).filter((name) => REPORTS[name].command === 'compare');

/** Runs `use` with a temporary folder, and removes the folder. */
function inTempDir(use) {
  const dir = mkdtempSync(join(tmpdir(), 'trialkit-site-'));
  try {
    return use(dir);
  } finally {
    rmSync(dir, { recursive: true });
  }
}

/** The reports that a page shows in a frame, in order. */
const framedReports = (text) =>
  [...text.matchAll(/<iframe class="report-frame" src="([^"]+)"/g)].map(([, src]) => src);

// The pages of this repository, made once and read into memory; the folder is removed again. The
// site build makes them for the real site, so the tests do not have to render every report.
const { paths, pages } = inTempDir((dir) => {
  const out = join(dir, 'docs');
  const generatedPaths = generate({ out, landing: join(dir, 'landing.json') });
  return {
    paths: generatedPaths,
    pages: new Map(generatedPaths.map((path) => [path, readFileSync(join(out, path), 'utf8')])),
  };
});

test('the HTML report of a history is one file with a link back to the docs', () => {
  inTempDir((out) => {
    assert.deepEqual(publishReports(out), [
      'support-triage',
      'compare-models',
      'compare-models-routing',
      'config-from-db',
    ]);
    for (const name of comparisons) assert.ok(!existsSync(join(out, `${name}.html`)));
    const file = join(out, `${smallest}.html`);
    assert.ok(existsSync(file), `${smallest}.html is written`);
    const html = readFileSync(file, 'utf8');
    assert.ok(html.startsWith('<!doctype html>'));
    assert.match(html, /<h1>trialkit report<\/h1>/);
    assert.equal(
      /<body>\n<p style="[^"]*"><a href="([^"]+)" target="_top">/.exec(html)?.[1],
      `${BASE}/guide/history-and-reports/`,
    );
    // Self-contained: it needs no script and no other file.
    assert.doesNotMatch(html, /<script|https?:\/\/|\ssrc=/);
  });
});

test('every frame of a page points to the report of a history', () => {
  const framed = [...pages.values()].flatMap(framedReports);
  for (const src of framed) {
    const name = src.replace(`${BASE}/reports/`, '').replace(/\.html$/, '');
    assert.ok(Object.hasOwn(REPORTS, name), `${src} names a history`);
    assert.equal(src, reportUrl(name), `${src} is the address of its report`);
  }
});

test('the report pages link back to a page that the site makes', () => {
  assert.ok(paths.includes(`${HISTORY_PAGE}.md`), `${HISTORY_PAGE} is a page`);
  assert.match(withBackLink('<body>\n<main>\n'), new RegExp(`href="${BASE}/${HISTORY_PAGE}/"`));
});

test('report evidence and each example show their HTML reports; the procedure stays short', () => {
  assert.deepEqual(framedReports(pages.get(`${HISTORY_PAGE}.md`)), []);
  const shown = framedReports(pages.get('guide/an-example-report.md'));
  assert.deepEqual(shown, [reportUrl('compare-models')]);
  for (const [name, { history, command }] of Object.entries(REPORTS)) {
    if (command === 'compare') continue;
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
  const url = `${BASE}/reports/support-triage.html`;
  assert.ok(frame.includes(`[Open it on its own page](${url})`));
  assert.equal(
    /<iframe class="report-frame" src="([^"]+)" title="[^"]+" loading="lazy" sandbox="[^"]+"><\/iframe>/.exec(
      frame,
    )?.[1],
    url,
  );
});

test('comparisons keep their text box but get no HTML link or iframe', () => {
  assert.ok(
    pages.has('guide/what-a-reviewer-sees-on-a-pull-request.md'),
    'the reviewer outcome summary has a stable page',
  );
  const page = pages.get('evidence/pr-outcomes.md');
  assert.ok(page, 'the full comments have an evidence page');
  assert.deepEqual(framedReports(page), []);
  const destinations = new Map([
    ['compare-models-live', 'examples/compare-models.md'],
    ['config-from-db-promotion', 'examples/config-from-db.md'],
  ]);
  for (const name of comparisons) {
    const source = `<!-- report:start ${name} -->\ncomment\n<!-- report:end -->\n`;
    const rendered = applyEdits(source, blockEdits(source, 'doc.md'));
    assert.equal(
      rendered,
      `<!-- report:start ${name} -->\n<div class="report-text">\ncomment\n</div>\n<!-- report:end -->\n`,
    );
    const destination = destinations.get(name) ?? 'evidence/pr-outcomes.md';
    const actual = pages.get(destination);
    assert.ok(actual?.includes(`<!-- report:start ${name} -->`), `${destination} shows ${name}`);
    assert.ok(!actual.includes(reportUrl(name)), `${name} has no nonexistent HTML link`);
  }
});

test('a report without one body line cannot get a link back', () => {
  assert.throws(() => withBackLink('<html></html>'), /no single "<body>" line/);
  assert.throws(() => withBackLink('<body>\n<body>\n'), /no single "<body>" line/);
});
