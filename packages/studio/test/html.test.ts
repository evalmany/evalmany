import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { html, raw } from '@trialkit/core/internal';
import { describe, expect, it } from 'vitest';
import { clip, excerpt, flag, oob, splitMessage } from '../src/page/html.js';
import {
  draftUpdates,
  gridUpdates,
  type PageState,
  page,
  trajectoryPanel,
  workspaceUpdates,
} from '../src/page/page.js';
import {
  finished,
  fragment,
  hostile,
  hostileComparison,
  modelSpan,
  pageState,
  present,
  row,
  span,
  toolSpan,
  view,
} from './page-fixtures.js';

function hostileState(overrides: Partial<PageState> = {}): PageState {
  const rows = [row(hostile, hostile, { expected: hostile, tags: [hostile] })];
  const events = finished('run-1', hostile, 1, 'fail', {
    output: hostile,
    error: { name: hostile, message: hostile },
    scores: [{ name: hostile, version: '1', value: 0, pass: false, reason: hostile }],
    spans: [
      modelSpan(hostile),
      toolSpan(hostile, { [hostile]: hostile }, hostile),
      span(hostile, { 'error.type': hostile }, { status: 'error' }),
    ],
  });
  const loaded = present(pageState().loaded, 'loaded');
  return pageState({
    loaded: {
      ...loaded,
      evalName: hostile,
      config: { prompt: hostile, nested: { value: 'saved' } },
      cases: rows,
    },
    config: { prompt: 'changed', nested: { value: hostile } },
    cases: rows,
    selected: [0],
    runCases: rows,
    events,
    headId: 'run-1',
    error: hostile,
    notice: hostile,
    canSave: true,
    runStale: true,
    ...overrides,
  });
}

describe('HTML', () => {
  it('escapes every interpolation, including attributes, textareas and nested fragments', () => {
    const text = html`<p title="${hostile}">${[html`<b>${hostile}</b>`, hostile]}</p>`.text;
    expect(text).not.toContain(hostile);
    expect(text).toContain('&lt;script&gt;');
    expect(text).toContain('&quot; hx-get=&quot;');
    expect(text).toContain('&lt;/textarea&gt;');
  });

  it('uses the shared builder for nested, trusted and optional markup', () => {
    const markup = html`${['&<>"\'', [html`<b>${'<x>'}</b>`, raw('<i>safe</i>')]]}${false}${null}${undefined}${0}${true}`;
    const document = fragment(String(markup));
    expect(document.textContent).toBe('&<>"\'<x>safe0true');
    expect(document.querySelector('b')?.textContent).toBe('<x>');
    expect(document.querySelector('i')?.textContent).toBe('safe');
  });

  it('writes a boolean attribute and an out-of-band attribute only when asked', () => {
    const text =
      html`<b${flag('disabled', true)}${flag('checked', false)}${oob(true)}${oob(false)}></b>`.text;
    const element = present(fragment(text).querySelector('b'), 'element');
    expect(element.hasAttribute('disabled')).toBe(true);
    expect(element.hasAttribute('checked')).toBe(false);
    expect(element.getAttribute('hx-swap-oob')).toBe('outerHTML');
    expect(
      fragment(`<b${oob(true, 'innerHTML')}></b>`)
        .querySelector('b')
        ?.getAttribute('hx-swap-oob'),
    ).toBe('innerHTML');
  });

  it('keeps hostile config, cases, errors, outputs, scores, spans, diffs and comparisons inert in the page and in every fragment', () => {
    const state = hostileState();
    const trial = new URLSearchParams({
      side: 'single',
      run: 'run-1',
      case: '0',
      trial: '1',
      from: '0',
    });
    const fragments = [
      page('token', state),
      page('token', hostileState({ error: undefined })),
      workspaceUpdates(state),
      draftUpdates(state, false),
      draftUpdates(hostileState({ error: undefined }), true),
      gridUpdates(state),
      gridUpdates(hostileState({ busy: 'run' }), 'run'),
      trajectoryPanel(state, trial),
    ];
    for (const text of fragments) {
      expect(text).toBeDefined();
      expect(text).not.toContain('<script>alert(1)</script>');
      expect(text).not.toContain('" hx-get="/steal"');
      expect(text).not.toContain('</textarea><script>');
      expect(text).toContain('&lt;script&gt;');
    }
    expect(page('token', state)).toContain('&lt;/textarea&gt;');
    const text = page('token', state);
    expect(text).toContain('"allowEval":false');
    expect(text).toContain('"allowScriptTags":false');
  });

  it('keeps a hostile pair inert', () => {
    const rows = [row(hostile, hostile)];
    const saved = view(
      'saved-run',
      rows,
      finished('saved-run', hostile, 1, 'pass', { output: hostile }),
    );
    const draft = view(
      'draft-run',
      rows,
      finished('draft-run', hostile, 1, 'fail', { output: hostile }),
    );
    const savedSide = { runId: 'saved-run', time: hostile, reused: true };
    const state = hostileState({
      pair: { saved, draft, comparison: hostileComparison(), savedSide },
    });
    const running = hostileState({ busy: 'pair-draft', pair: { saved, draft, savedSide } });
    for (const text of [
      page('token', state),
      gridUpdates(state),
      workspaceUpdates(state),
      gridUpdates(running, 'pair-saved'),
    ]) {
      expect(text).not.toContain('<script>alert(1)</script>');
      expect(text).not.toContain('" hx-get="/steal"');
      expect(text).toContain('&lt;script&gt;');
    }
    expect(page('token', state)).toContain('Saved config: reused the run from');
    const refused = hostileState({ pair: { saved, draft, comparison: { refused: hostile } } });
    expect(page('token', refused)).not.toContain('<script>alert(1)</script>');
    expect(page('token', refused)).toContain('&lt;script&gt;');
  });

  it.each(['\nfirst\nsecond', 'first\r\nsecond'])(
    'renders a multiline config string in an escaped textarea: %j',
    (prompt) => {
      const current = pageState({ config: { prompt: `${prompt}</textarea>` } });
      const text = page('token', current);
      const field = fragment(text).querySelector<HTMLTextAreaElement>('textarea[name="config.0"]');
      expect(field?.value).toBe(`${prompt.replace(/\r\n/g, '\n')}</textarea>`);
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

describe('clip', () => {
  it('returns a text that fits, whatever its characters', () => {
    expect(clip('', 10)).toBe('');
    expect(clip('abcdefghij', 10)).toBe('abcdefghij');
    expect(clip('€€€', 9)).toBe('€€€');
  });

  it('cuts a longer text so that it and the mark fit in the limit of UTF-8 bytes', () => {
    expect(clip('abcdefghijk', 10)).toBe('abcdefg…');
    expect(Buffer.byteLength(clip('abcdefghijk', 10))).toBe(10);
    expect(clip('x'.repeat(5000), 1024)).toBe(`${'x'.repeat(1021)}…`);
  });

  it('never cuts inside a character, and counts bytes, not characters', () => {
    // `€` is 3 bytes. Limit 10: the mark takes 3, so 2 characters fit in the 7 bytes that remain.
    expect(clip('€€€€€', 10)).toBe('€€…');
    // `😀` is a surrogate pair and 4 bytes: one fits in 7 bytes, and never half of one.
    expect(clip('😀😀😀😀', 10)).toBe('😀…');
    for (const limit of [4, 5, 6, 7, 8, 9]) {
      const clipped = clip('a😀b€c'.repeat(10), limit);
      expect(Buffer.byteLength(clipped)).toBeLessThanOrEqual(limit);
      expect(clipped).not.toContain('\uFFFD');
      expect(clipped).toBe(Buffer.from(clipped).toString());
    }
  });

  it('reads no more of a huge text than the limit', () => {
    const huge = 'x'.repeat(50_000_000);
    expect(clip(huge, 100)).toBe(`${'x'.repeat(97)}…`);
  });
});

describe('excerpt', () => {
  it('shows a string as it is and any other value as JSON, on one line', () => {
    expect(excerpt('Hello,\n  I was\tcharged')).toBe('Hello, I was charged');
    expect(excerpt({ a: [1, 2] })).toBe('{"a":[1,2]}');
    expect(excerpt(null)).toBe('null');
    expect(excerpt(undefined)).toBe('');
  });

  it('clips to the limit', () => {
    expect(Buffer.byteLength(excerpt('word '.repeat(100)))).toBeLessThanOrEqual(80);
    expect(excerpt('word '.repeat(100)).endsWith('…')).toBe(true);
  });
});

describe('splitMessage', () => {
  it('puts the first line apart and the other lines behind a disclosure', () => {
    const { first, rest } = splitMessage('Run failed\nChild exit code: 1\nTypeError: <x>');
    expect(first).toBe('Run failed');
    expect(rest?.text).toBe(
      '<details><summary>Details</summary><pre>Child exit code: 1\nTypeError: &lt;x&gt;</pre></details>',
    );
  });

  it('has no disclosure for one line, and keeps an empty message', () => {
    expect(splitMessage('Only this')).toEqual({ first: 'Only this', rest: undefined });
    expect(splitMessage('')).toEqual({ first: '', rest: undefined });
  });
});
