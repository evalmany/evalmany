import { describe, expect, it } from 'vitest';
import { canRun, controls, status, summary } from '../src/page/bar.js';
import {
  draftUpdates,
  gridUpdates,
  type PageState,
  page,
  workspaceUpdates,
} from '../src/page/page.js';
import { discoveryState, pageState, present, view } from './page-fixtures.js';

function button(label: string, from: string): string {
  return present(new RegExp(`<button[^>]*>${label}</button>`).exec(from)?.[0], `${label} button`);
}

function isDisabled(tag: string): boolean {
  return /\sdisabled(?=[\s>])/.test(tag);
}

const RUN_AND_COMPARE = 'Run and compare';
const RUN_ALONE = 'Run without comparing';

describe('the action bar', () => {
  it('is in the page outside the workspace that actions replace, with the one live region', () => {
    const text = page('token', pageState());
    const workspace = text.indexOf('id="workspace"');
    for (const part of ['id="summary"', 'id="controls"', 'id="status"']) {
      expect(text.indexOf(part)).toBeGreaterThan(-1);
      expect(text.indexOf(part)).toBeLessThan(workspace);
    }
    expect(text.match(/aria-live/g)).toHaveLength(1);
    expect(text).toContain('<div id="status" role="status" aria-live="polite">');
  });

  it('updates the live region by its content, never by replacing the node', () => {
    const update = status(pageState({ notice: 'Saved.' }), true).text;
    expect(update).toBe(
      '<div id="status" hx-swap-oob="innerHTML"><p class="notice">Saved.</p></div>',
    );
    expect(update).not.toContain('aria-live');
    expect(update).not.toContain('role=');
  });

  describe('the Run buttons', () => {
    it('are Run and compare, the main action, Run without comparing, and Stop', () => {
      const text = controls(pageState()).text;
      const labels = [...text.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map(
        ([, label]) => label,
      );
      expect(labels).toEqual([RUN_AND_COMPARE, RUN_ALONE, 'Stop']);
      expect(button(RUN_AND_COMPARE, text)).toContain('class="primary"');
      expect(button(RUN_AND_COMPARE, text)).toContain('hx-post="/run-pair"');
      expect(button(RUN_ALONE, text)).toContain('hx-post="/run"');
      expect(button(RUN_ALONE, text)).not.toContain('primary');
    });

    it.each([
      ['a valid form with a case selected', {}, true],
      ['no case selected', { selected: [] }, false],
      ['an action that runs', { busy: 'save' }, false],
      ['a form that is not valid', { form: new URLSearchParams('trials=0') }, false],
      ['a studio that did not load', { loaded: undefined }, false],
    ] satisfies [string, Partial<PageState>, boolean][])(
      'are enabled for %s: %s',
      (_, overrides, enabled) => {
        const state = pageState(overrides);
        expect(canRun(state)).toBe(enabled);
        for (const label of [RUN_AND_COMPARE, RUN_ALONE]) {
          expect(isDisabled(button(label, controls(state).text))).toBe(!enabled);
        }
      },
    );

    it('says why they are off when no case is selected', () => {
      expect(summary(pageState({ selected: [] })).text).toContain('0 of 2 cases selected');
      expect(summary(pageState({ selected: [] })).text).toContain('Select a case to run.');
    });

    it('let a test file without a case source run once to list its cases, but not compare', () => {
      const state = discoveryState();
      expect(canRun(state)).toBe(true);
      expect(isDisabled(button(RUN_ALONE, controls(state).text))).toBe(false);
      expect(isDisabled(button(RUN_AND_COMPARE, controls(state).text))).toBe(true);
      expect(summary(state).text).toContain('The first run lists the cases');
    });

    it('keep the editor on a click: they swap Results and Reset only, and queue behind a change in the form', () => {
      for (const label of [RUN_AND_COMPARE, RUN_ALONE]) {
        const tag = button(label, controls(pageState()).text);
        expect(tag).toContain('hx-include="#editor"');
        expect(tag).toContain('hx-target="#results" hx-select="#results"');
        expect(tag).toContain('hx-select-oob="#reset,#form-version"');
        expect(tag).toContain('hx-sync="#editor:queue last"');
      }
    });
  });

  describe('Stop', () => {
    it('works only while an action runs', () => {
      expect(isDisabled(button('Stop', controls(pageState()).text))).toBe(true);
      expect(isDisabled(button('Stop', controls(pageState({ busy: 'run' })).text))).toBe(false);
    });

    it.each(['load', 'run', 'pair-saved', 'pair-draft', 'save'] as const)(
      'stays mounted while the page polls a %s action, and the last poll updates the controls',
      (busy) => {
        const state = pageState({ busy });
        expect(page('token', state)).toMatch(
          /<button(?=[^>]*hx-post="\/stop")(?![^>]*disabled)[^>]*>Stop<\/button>/,
        );
        expect(workspaceUpdates(state)).toMatch(
          /<button(?=[^>]*hx-post="\/stop")(?![^>]*disabled)[^>]*>Stop<\/button>/,
        );
        const polling = gridUpdates(state);
        expect(polling).toContain('hx-trigger="every 1s"');
        expect(polling).not.toContain('id="controls"');
        const last = gridUpdates(pageState());
        expect(last).not.toContain('hx-trigger="every 1s"');
        expect(last).toContain('id="controls" hx-swap-oob="outerHTML"');
      },
    );

    it('does not swap the page when it answers', () => {
      expect(button('Stop', controls(pageState({ busy: 'run' })).text)).toContain('hx-swap="none"');
    });
  });

  describe('the estimate', () => {
    it('counts one run, and the saved config too when no run of it can be reused', () => {
      const text = summary(pageState()).text;
      expect(text).toContain('2 of 2 cases selected, 2 trials per case.');
      expect(text).toContain('About 8 calls (16 with the saved config).');
    });

    it('counts only one run when a run of the saved config can be reused', () => {
      const text = summary(pageState({ reusableSavedRun: true })).text;
      expect(text).toContain('About 8 calls.');
      expect(text).not.toContain('with the saved config');
    });

    it('follows the selection and the trial count', () => {
      const text = summary(pageState({ selected: [1], trials: 1 })).text;
      expect(text).toContain('1 of 2 cases selected, 1 trial per case.');
      expect(text).toContain('About 2 calls (4 with the saved config).');
    });

    it('says call for one call, and counts a second run for it', () => {
      const state = pageState({ selected: [0], trials: 1 });
      const policy = { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 };
      const loaded = { ...present(state.loaded, 'loaded'), policy };
      expect(summary({ ...state, loaded }).text).toContain(
        'About 1 call (2 with the saved config).',
      );
    });

    it('does not double zero calls', () => {
      const text = summary(pageState({ selected: [] })).text;
      expect(text).toContain('About 0 calls.');
      expect(text).not.toContain('with the saved config');
    });

    it('says unknown when the saved policy could not be reloaded', () => {
      for (const reusableSavedRun of [false, true]) {
        const text = summary(pageState({ policyCurrent: false, reusableSavedRun })).text;
        expect(text).toContain('Calls: unknown; the saved policy could not be reloaded.');
        expect(text).not.toContain('About');
      }
    });

    it('says unknown until the first run of a test file, which has no policy before it', () => {
      expect(summary(discoveryState()).text).toContain('Calls: unknown until the first run.');
    });

    it('is empty before the studio loads', () => {
      expect(summary(pageState({ loaded: undefined })).text).toBe('<p id="summary"></p>');
    });

    it('is a fragment of its own for a change in the form', () => {
      expect(summary(pageState(), true).text).toMatch(/^<p id="summary" hx-swap-oob="outerHTML">/);
    });
  });

  describe('the status line', () => {
    it('shows the first line of an error and keeps the exit code and stderr behind Details', () => {
      const text = status(
        pageState({ error: 'Run failed\nChild exit code: 1\nTypeError: x' }),
      ).text;
      expect(text).toContain('<p class="error">Run failed</p>');
      expect(text).toContain(
        '<details><summary>Details</summary><pre>Child exit code: 1\nTypeError: x</pre></details>',
      );
      expect(status(pageState({ error: 'Just this' })).text).not.toContain('<details>');
    });

    it.each([
      ['load', 'Loading the studio…'],
      ['run', 'Running your changes…'],
      ['pair-saved', 'Running the saved config (1 of 2)…'],
      ['pair-draft', 'Running your changes (2 of 2)…'],
      ['save', 'Saving…'],
    ] as const)('names the %s action while it runs', (busy, words) => {
      expect(status(pageState({ busy })).text).toContain(`<p>${words}</p>`);
    });

    it('does not count two runs when the comparison reuses a run of the saved config', () => {
      const side = { runId: 'earlier', time: '2026-03-04T10:15:00.000Z' };
      const pair = (reused: boolean) => ({
        saved: view('earlier', [], []),
        draft: view(undefined, [], []),
        savedSide: { ...side, reused },
      });
      expect(status(pageState({ busy: 'pair-draft', pair: pair(true) })).text).toContain(
        '<p>Running your changes…</p>',
      );
      expect(status(pageState({ busy: 'pair-draft', pair: pair(false) })).text).toContain(
        '<p>Running your changes (2 of 2)…</p>',
      );
    });

    it('shows an error before a running action, and both before a notice', () => {
      const state = pageState({ busy: 'run', notice: 'Saved.', error: 'Broken' });
      expect(status(state).text).toContain('Broken');
      expect(status(state).text).not.toContain('Running');
      expect(status(pageState({ busy: 'run', notice: 'Saved.' })).text).not.toContain('Saved.');
      expect(status(pageState({ notice: 'Saved.' })).text).toContain(
        '<p class="notice">Saved.</p>',
      );
    });

    it('is empty when there is nothing to say', () => {
      expect(status(pageState()).text).toBe(
        '<div id="status" role="status" aria-live="polite"></div>',
      );
    });

    it('offers to load again before the first load, and when the saved policy is stale', () => {
      const failed = pageState({ loaded: undefined, error: 'load failed' });
      const notLoaded = status(failed).text;
      expect(notLoaded).toContain('hx-post="/load" hx-target="#workspace"');
      const stale = status(pageState({ error: 'reload failed', policyCurrent: false })).text;
      expect(stale).toContain('hx-post="/load" hx-target="#results" hx-select="#results"');
      expect(stale).toContain('hx-select-oob="#reset,#form-version"');
      expect(
        status(pageState({ error: 'x', busy: 'load', policyCurrent: false })).text,
      ).not.toContain('Retry load');
      expect(status(pageState({ error: 'x' })).text).not.toContain('Retry load');
    });
  });

  describe('a change in the form', () => {
    it('sends the status, the estimate, the note, Save and what changed, and leaves the editor and the grid', () => {
      const text = draftUpdates(pageState(), true);
      for (const part of [
        '<div id="status" hx-swap-oob="innerHTML">',
        '<p id="summary" hx-swap-oob="outerHTML">',
        '<div id="run-note" hx-swap-oob="outerHTML">',
        '<section id="save" hx-swap-oob="outerHTML">',
        '<p id="changes-summary" hx-swap-oob="outerHTML">',
      ]) {
        expect(text).toContain(part);
      }
      for (const part of ['id="editor"', 'id="workspace"', 'id="grid"', 'id="results"']) {
        expect(text).not.toContain(part);
      }
    });

    it('swaps the Run buttons only when whether they work changed', () => {
      const state = pageState();
      expect(draftUpdates(state, true)).not.toContain('id="controls"');
      expect(draftUpdates(state, false)).toContain('<div id="controls" hx-swap-oob="outerHTML">');
      const none = pageState({ selected: [] });
      expect(draftUpdates(none, false)).not.toContain('id="controls"');
      const swapped = draftUpdates(none, true);
      expect(swapped).toContain('id="controls"');
      expect(isDisabled(button(RUN_ALONE, swapped))).toBe(true);
    });

    it('never swaps Reset to saved, which a click right after an edit needs in place', () => {
      const changed = pageState({ config: { prompt: 'new', retries: 1 } });
      for (const state of [pageState(), changed, { ...changed, form: new URLSearchParams('x=') }]) {
        expect(draftUpdates(state, true)).not.toContain('id="reset"');
        expect(draftUpdates(state, false)).not.toContain('id="reset"');
      }
    });
  });
});
