import { describe, expect, it } from 'vitest';
import { FormIndex } from '../src/form-field.js';
import { canRun, controls, status, summary } from '../src/page/bar.js';
import { type PageState, page } from '../src/page/page.js';
import { discoveryState, fragment, pageState, present, view } from './page-fixtures.js';

function button(label: string, from: string): HTMLButtonElement {
  const buttons = fragment(from).querySelectorAll<HTMLButtonElement>('button');
  return present(
    [...buttons].find((item) => item.textContent === label),
    `${label} button`,
  );
}

function isDisabled(tag: HTMLButtonElement): boolean {
  return tag.disabled;
}

const RUN_AND_COMPARE = 'Run and compare';
const RUN_ALONE = 'Run without comparing';

describe('the action bar', () => {
  it('is in the page outside the workspace that actions replace, with the one live region', () => {
    const document = fragment(page('token', pageState()));
    const workspace = document.querySelector('#workspace');
    for (const id of ['summary', 'controls', 'status']) {
      const part = document.querySelector(`#${id}`);
      expect(part).not.toBeNull();
      expect(workspace?.contains(part)).toBe(false);
    }
    expect(document.querySelectorAll('[aria-live]')).toHaveLength(1);
    expect(document.querySelector('[role="status"]')?.getAttribute('aria-live')).toBe('polite');
  });

  describe('the Run buttons', () => {
    it('are Run and compare, the main action, Run without comparing, and Stop', () => {
      const text = controls(pageState()).text;
      const buttons = [...fragment(text).querySelectorAll('button')];
      expect(buttons.map((item) => item.textContent)).toEqual([RUN_AND_COMPARE, RUN_ALONE, 'Stop']);
      expect(button(RUN_AND_COMPARE, text).classList.contains('primary')).toBe(true);
      expect(button(RUN_ALONE, text).classList.contains('primary')).toBe(false);
    });

    it.each([
      ['a valid form with a case selected', {}, true],
      ['no case selected', { selected: [] }, false],
      ['an action that runs', { busy: 'save' }, false],
      ['a form that is not valid', { form: new FormIndex([['trials', '0']]) }, false],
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
  });

  describe('Stop', () => {
    it('works only while an action runs', () => {
      expect(isDisabled(button('Stop', controls(pageState()).text))).toBe(true);
      expect(isDisabled(button('Stop', controls(pageState({ busy: 'run' })).text))).toBe(false);
    });
  });

  describe('the estimate', () => {
    it('bounds attempts only if run with the loaded saved settings', () => {
      const text = summary(pageState()).text;
      expect(text).toContain('2 of 2 cases selected, 2 trials per case.');
      expect(text).toContain('At most 6 trial attempts if run with the loaded saved settings.');
      expect(text).toContain('Draft attempts are unknown until the draft policy is resolved.');
    });

    it('follows the selection and the trial count', () => {
      const text = summary(pageState({ selected: [1], trials: 1 })).text;
      expect(text).toContain('1 of 2 cases selected, 1 trial per case.');
      expect(text).toContain('At most 2 trial attempts if run with the loaded saved settings.');
    });

    it('uses singular for one saved attempt', () => {
      const state = pageState({ selected: [0], trials: 1 });
      const policy = { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 };
      const loaded = { ...present(state.loaded, 'loaded'), policy };
      expect(summary({ ...state, loaded }).text).toContain(
        'At most 1 trial attempt if run with the loaded saved settings.',
      );
    });

    it('adds one error allowance per case, not per counted trial', () => {
      const text = summary(pageState({ selected: [0], trials: 2 })).text;
      expect(text).toContain('At most 3 trial attempts if run with the loaded saved settings.');
      expect(text).toContain('Provider calls can differ.');
    });

    it('asks for a selection instead of estimating when there is no work to select', () => {
      const text = summary(pageState({ selected: [] })).text;
      expect(text).toContain('Select a case to run.');
      expect(text).not.toContain('At most');
    });

    it('says unknown when the saved policy could not be reloaded', () => {
      const text = summary(pageState({ policyCurrent: false })).text;
      expect(text).toContain('Trial attempts: unknown; the saved policy could not be reloaded.');
      expect(text).not.toContain('At most');
    });

    it('leaves test-file estimates unknown even after a prior run', () => {
      const unresolved = 'Trial attempts: unknown until the run resolves its policy.';
      expect(summary(discoveryState()).text).toContain(unresolved);
      const text = summary(pageState({ policyFromRun: true })).text;
      expect(text).toContain(unresolved);
      expect(text).not.toContain('At most');
    });

    it('does not print an unsafe rounded attempt count', () => {
      const text = summary(pageState({ trials: Number.MAX_SAFE_INTEGER })).text;
      expect(text).toContain('Trial attempts: unknown; the saved estimate is too large.');
      expect(text).not.toContain('At most');
    });

    it('is empty before the studio loads', () => {
      expect(fragment(summary(pageState({ loaded: undefined })).text).textContent).toBe('');
    });
  });

  describe('the status line', () => {
    it('shows the first line of an error and keeps the exit code and stderr behind Details', () => {
      const text = status(
        pageState({ error: 'Run failed\nChild exit code: 1\nTypeError: x' }),
      ).text;
      const document = fragment(text);
      expect(document.querySelector('.error')?.textContent).toBe('Run failed');
      expect(document.querySelector('details pre')?.textContent).toBe(
        'Child exit code: 1\nTypeError: x',
      );
      expect(
        fragment(status(pageState({ error: 'Just this' })).text).querySelector('details'),
      ).toBeNull();
    });

    it.each([
      ['load', 'Loading the studio…'],
      ['run', 'Running your changes…'],
      ['pair-saved', 'Running the saved config (1 of 2)…'],
      ['pair-draft', 'Running your changes (2 of 2)…'],
      ['save', 'Saving…'],
    ] as const)('names the %s action while it runs', (busy, words) => {
      expect(status(pageState({ busy })).text).toContain(words);
    });

    it('does not count two runs when the comparison reuses a run of the saved config', () => {
      const side = { runId: 'earlier', time: '2026-03-04T10:15:00.000Z' };
      const pair = (reused: boolean) => ({
        saved: view('earlier', [], []),
        draft: view(undefined, [], []),
        savedSide: { ...side, reused },
      });
      expect(status(pageState({ busy: 'pair-draft', pair: pair(true) })).text).toContain(
        'Running your changes…',
      );
      expect(status(pageState({ busy: 'pair-draft', pair: pair(false) })).text).toContain(
        'Running your changes (2 of 2)…',
      );
    });

    it('shows an error before a running action, and both before a notice', () => {
      const state = pageState({ busy: 'run', notice: 'Saved.', error: 'Broken' });
      expect(status(state).text).toContain('Broken');
      expect(status(state).text).not.toContain('Running');
      expect(status(pageState({ busy: 'run', notice: 'Saved.' })).text).not.toContain('Saved.');
      expect(status(pageState({ notice: 'Saved.' })).text).toContain('Saved.');
    });

    it('is empty when there is nothing to say', () => {
      expect(fragment(status(pageState()).text).textContent).toBe('');
    });

    it('offers to load again before the first load, and when the saved policy is stale', () => {
      const failed = pageState({ loaded: undefined, error: 'load failed' });
      const notLoaded = status(failed).text;
      expect(notLoaded).toContain('Retry load');
      const stale = status(pageState({ error: 'reload failed', policyCurrent: false })).text;
      expect(stale).toContain('Retry load');
      expect(
        status(pageState({ error: 'x', busy: 'load', policyCurrent: false })).text,
      ).not.toContain('Retry load');
      expect(status(pageState({ error: 'x' })).text).not.toContain('Retry load');
    });
  });
});
