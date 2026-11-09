import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { html } from '../src/html.js';
import { gridUpdates, type PageState, page } from '../src/page.js';

const hostile = '<script>alert(1)</script>" hx-get="/steal" </textarea>';

function state(): PageState {
  const row = { id: hostile, input: hostile, expected: hostile, tags: [hostile] };
  const config = { prompt: hostile, nested: { value: hostile } };
  return {
    loaded: {
      evalName: hostile,
      config: { prompt: 'saved', nested: {} },
      cases: [{ id: hostile, input: 'saved' }],
      casesEditable: true,
      policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 1 },
      scorers: [],
    },
    config,
    cases: [row],
    selected: [0],
    trials: 1,
    runCases: [row],
    busy: undefined,
    error: hostile,
    form: undefined,
    headId: 'head',
    needsBase: false,
    baselineCalls: 0,
    policyCurrent: true,
    canSave: true,
    events: [
      {
        type: 'Attachment',
        schemaVersion: 1,
        runId: 'head',
        time: '',
        caseId: hostile,
        trial: 1,
        name: 'run',
        value: { input: 'in', output: hostile },
      },
      {
        type: 'TrialCompleted',
        schemaVersion: 1,
        runId: 'head',
        time: '',
        caseId: hostile,
        trial: 1,
        outcome: 'fail',
        durationMs: 1,
        error: { name: hostile, message: hostile },
        scores: [{ name: hostile, version: '1', pass: false, value: 0, reason: hostile }],
      },
    ],
    comparison: {
      compared: 1,
      total: 1,
      verdict: false,
      notComparable: [hostile],
      comparison: {
        by: [],
        gate: { flips: 'none', rate: false },
        regressed: false,
        notCompared: [],
        evals: [
          {
            flips: [{ caseId: hostile, base: { outcome: 'pass' }, head: { outcome: 'fail' } }],
            rates: {
              cases: { base: null, head: null, change: null },
              trials: { base: null, head: null, change: null },
            },
          },
        ],
      } as unknown as NonNullable<PageState['comparison']>['comparison'],
    },
  };
}

describe('HTML', () => {
  it('escapes every interpolation, including attributes, textareas and nested fragments', () => {
    const text = html`<p title="${hostile}">${[html`<b>${hostile}</b>`, hostile]}</p>`.text;
    expect(text).not.toContain(hostile);
    expect(text).toContain('&lt;script&gt;');
    expect(text).toContain('&quot; hx-get=&quot;');
    expect(text).toContain('&lt;/textarea&gt;');
  });

  it('keeps hostile config, cases, errors, outputs, scores, diffs and comparisons inert in the page and polling fragments', () => {
    for (const text of [page('token', state()), gridUpdates(state())]) {
      expect(text).not.toContain('<script>alert(1)</script>');
      expect(text).not.toContain('" hx-get="/steal"');
      expect(text).not.toContain('</textarea><script>');
      expect(text).toContain('&lt;script&gt;');
      expect(text).toContain('&lt;/textarea&gt;');
    }
    const text = page('token', state());
    expect(text).toContain('"allowEval":false');
    expect(text).toContain('"allowScriptTags":false');
    expect(text).not.toContain('No regression.</p>');
    expect(text).toContain('Most model calls: 2');
  });

  it.each(['\nfirst\nsecond', 'first\r\nsecond'])(
    'renders a multiline config string in an escaped textarea: %j',
    (prompt) => {
      const current = state();
      current.config = { prompt: `${prompt}</textarea>` };
      const text = page('token', current);
      // The browser discards the first newline after the opening tag.
      expect(text).toContain(
        `<textarea name="config.0" rows="4">\n${prompt}&lt;/textarea&gt;</textarea>`,
      );
    },
  );

  it.each(['load', 'run', 'baseline', 'save'] as const)(
    'keeps Stop mounted while polling a %s action',
    (busy) => {
      const current = state();
      current.busy = busy;
      expect(page('token', current)).toMatch(
        /<button(?=[^>]*hx-post="\/stop")(?![^>]*disabled)[^>]*>Stop<\/button>/,
      );
      const updates = gridUpdates(current);
      expect(updates).toContain('hx-trigger="every 1s"');
      expect(updates).not.toContain('id="controls"');
      current.busy = undefined;
      expect(gridUpdates(current)).toContain('id="controls" hx-swap-oob="outerHTML"');
    },
  );

  it('pins the exact npm htmx 2.0.11 distribution', async () => {
    const bytes = await readFile(new URL('../static/htmx.min.js', import.meta.url));
    expect(bytes.toString()).toContain('version:"2.0.11"');
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(
      'd6fdc75f204e6bdefa99b69bf1e6d4ac69b8a364f77929f45c13476b4000f717',
    );
  });
});
