import type { HistoryRun } from 'evalmany';
import { describe, expect, it } from 'vitest';
import type { StudioComparison } from '../src/comparison-result.js';
import { compare } from '../src/page/comparison-view.js';
import type { PageState } from '../src/page/page.js';
import { comparePair } from '../src/server/saved-run.js';
import { withRecorder } from './compare-history.js';
import {
  comparisonOf,
  discoveryState,
  fragment,
  hostile,
  pageState,
  started,
} from './page-fixtures.js';

const SAVED = { model: 'small' };
const CHANGED = { model: 'large' };
const PASS = { a: 'pass', b: 'pass', c: 'pass' } as const;
const NO_VERDICT = { total: 3, selectionEdited: false };

function order(text: string, parts: string[]): number[] {
  return parts.map((part) => text.indexOf(part));
}

function inOrder(positions: number[]): boolean {
  return positions.every(
    (position, index) => position > -1 && position >= (positions[index - 1] ?? -1),
  );
}

/** The comparison of two real runs, which must not be refused. */
function compared(
  saved: HistoryRun,
  changed: HistoryRun,
  options: { total: number; selectionEdited: boolean } = NO_VERDICT,
): StudioComparison {
  const result = comparePair(saved, changed, options);
  if ('refused' in result) throw new Error(result.refused);
  return result;
}

/** The page state of a comparison of your changes with the saved config. */
function pairState(
  comparison: NonNullable<PageState['pair']>['comparison'],
  overrides: Partial<NonNullable<PageState['pair']>> = {},
): PageState {
  const runs = { saved: { cases: [], events: [] }, draft: { cases: [], events: [] } };
  return pageState({ pair: { ...runs, comparison, ...overrides } });
}

describe('Your changes vs saved', () => {
  it('says Gate passed, lists a flip that the gate ignores, and then shows the rates', async () => {
    await withRecorder(async (record) => {
      const saved = await record({ time: '2026-11-01T10:00:00Z', script: PASS, config: SAVED });
      const changed = await record({
        time: '2026-11-02T10:00:00Z',
        script: { a: 'fail', b: 'pass', c: 'pass' },
        config: CHANGED,
      });
      const text = compare(pairState(compared(saved, changed))).text;
      const document = fragment(text);
      expect(document.querySelector('h2')?.textContent).toBe('Your changes vs saved');
      expect(document.textContent).toContain('Gate passed.');
      expect(document.textContent).not.toContain('Gate failed:');
      expect(document.querySelector('.flip')?.textContent).toContain('a: pass → fail');
      expect(document.querySelector('.kind')?.textContent).toBe('flipped');
      expect(document.textContent).toContain(
        'Only a case tagged regression fails the gate when it goes from pass to fail.',
      );
      expect(
        inOrder(
          order(text, [
            'Gate passed.',
            'class="flips"',
            'Compared 3 of 3 cases.',
            'Case pass rate: 100.0% → 66.7%',
          ]),
        ),
      ).toBe(true);
      expect(text).toContain('Trial pass rate: 100.0% → 66.7%.');
    });
  });

  it('says Regression with its reasons when a gated case fails', async () => {
    await withRecorder(async (record) => {
      const tags = { a: ['regression'] };
      const saved = await record({
        time: '2026-11-01T10:00:00Z',
        script: PASS,
        config: SAVED,
        tags,
      });
      const changed = await record({
        time: '2026-11-02T10:00:00Z',
        script: { a: 'fail', b: 'pass', c: 'pass' },
        config: CHANGED,
        tags,
      });
      const text = compare(pairState(compared(saved, changed))).text;
      const document = fragment(text);
      expect(document.textContent).toContain('Gate failed: quality regression.');
      expect(document.textContent).toContain('gated cases changed from pass to fail: a');
      expect(document.querySelector('.flip')?.textContent).toContain('a: pass → fail');
      expect(document.querySelector('.kind')?.textContent).toBe('regression');
      expect(text).not.toContain('Gate passed');
      expect(text).not.toContain('fails the gate when it goes from pass to fail');
    });
  });

  it('lists each reason that the gate gives', () => {
    const regression = {
      cases: ['a', 'b'],
      errored: ['c'],
      removed: ['d'],
      partial: { ran: 2, size: 5 },
      checks: ['e'],
      trialPassRate: true,
      stoppedEarly: true,
    };
    const text = compare(pairState(comparisonOf([], regression))).text;
    for (const reason of [
      'gated cases changed from pass to fail: a, b',
      'cases ended in error: c',
      'gated cases have no result: d',
      'only 2 of 5 cases have a result',
      'set checks changed to fail: e',
      'the trial pass rate fell, with its 95% interval below 0',
      'the run stopped early',
    ]) {
      expect(text).toContain(reason);
    }
    const one = compare(
      pairState(
        comparisonOf([], {
          cases: [],
          errored: [],
          checks: [],
          trialPassRate: true,
          stoppedEarly: false,
        }),
      ),
    ).text;
    expect(fragment(one).querySelectorAll('li')).toHaveLength(1);
  });

  it.each(['infrastructure', 'misuse'] as const)(
    'keeps %s errors separate from quality',
    (errorClass) => {
      const item = comparisonOf([], {
        cases: [],
        errored: ['a'],
        checks: [],
        trialPassRate: false,
        stoppedEarly: false,
      });
      const entry = item.comparison.evals[0];
      if (!entry) throw new Error('comparison has no eval');
      const category = errorClass === 'infrastructure' ? 'errors-infrastructure' : 'errors-misuse';
      item.comparison.failureCategories = [category];
      entry.failureCategories = [category];
      entry.errors = [{ kind: 'case', name: 'a', errorClass, message: 'HTTP 503 <unavailable>' }];
      const document = fragment(compare(pairState(item)).text);
      expect(document.textContent).toContain(`Gate failed: errors (${errorClass}).`);
      expect(document.textContent).toContain(`${errorClass}: HTTP 503 <unavailable>`);
      expect(document.textContent).not.toContain('quality regression');
      expect(document.querySelector('unavailable')).toBeNull();
    },
  );

  it('names the gate that a flip needs: any case, no case, or a tag', () => {
    const flips = [{ caseId: 'a', kind: 'flipped', base: 'pass', head: 'fail' }];
    const words = (gate: unknown) => compare(pairState(comparisonOf(flips, null, gate))).text;
    expect(words('all')).toContain('Any case that goes from pass to fail fails the gate.');
    expect(words('none')).toContain('No flip of a case fails the gate.');
    expect(words(['x', 'y'])).toContain('Only a case tagged x or y fails the gate');
    const kinds = [{ caseId: 'a', kind: 'improvement', base: 'fail', head: 'pass' }];
    expect(compare(pairState(comparisonOf(kinds))).text).not.toContain('fails the gate');
  });

  it('gives no verdict, and says why, when the runs covered only some of the cases', async () => {
    await withRecorder(async (record) => {
      const saved = await record({ time: '2026-11-01T10:00:00Z', script: PASS, config: SAVED });
      const changed = await record({
        time: '2026-11-02T10:00:00Z',
        script: { a: 'pass', b: 'fail' },
        config: CHANGED,
      });
      const text = compare(pairState(compared(saved, changed))).text;
      expect(text).toContain('No gate verdict: only 2 of 3 cases were compared.');
      expect(text).toContain('Compared 2 of 3 cases.');
      expect(text).not.toContain('Gate passed');
      expect(text).not.toContain('Gate failed:');
      // The flip and the rates still show.
      expect(text).toContain('b: pass → fail');
      expect(text).toContain('Case pass rate: 100.0% → 50.0%');
    });
  });

  it('says that no case was compared when the runs share none', async () => {
    await withRecorder(async (record) => {
      const saved = await record({
        time: '2026-11-01T10:00:00Z',
        script: { a: 'pass' },
        config: SAVED,
      });
      const changed = await record({
        time: '2026-11-02T10:00:00Z',
        script: { x: 'pass' },
        config: CHANGED,
      });
      const text = compare(
        pairState(compared(saved, changed, { total: 1, selectionEdited: false })),
      ).text;
      expect(text).toContain('No gate verdict: only 0 of 1 cases were compared.');
      expect(text).toContain('Compared 0 of 1 cases.');
      expect(text).not.toContain('class="flips"');
      expect(text).not.toContain('Case pass rate');
    });
  });

  it('compares edited cases, since both runs ran the same rows, but gives no verdict for edited rows', async () => {
    await withRecorder(async (record) => {
      const saved = await record({ time: '2026-11-01T10:00:00Z', script: PASS, config: SAVED });
      const changed = await record({
        time: '2026-11-02T10:00:00Z',
        script: { a: 'fail', b: 'pass', c: 'pass' },
        config: CHANGED,
      });
      const edited = compare(
        pairState(compared(saved, changed, { total: 3, selectionEdited: true })),
      ).text;
      expect(edited).toContain('No gate verdict: the cases differ from the saved cases.');
      expect(edited).toContain('Compared 3 of 3 cases.');
      expect(edited).toContain('a: pass → fail');
      const verdict = compare(pairState(compared(saved, changed))).text;
      expect(verdict).toContain('Gate passed.');
      expect(verdict).not.toContain('No gate verdict');
    });
  });

  it('says that the comparison appears when the runs end', () => {
    const text = compare(pairState(undefined)).text;
    expect(text).toContain('The comparison appears when the runs end.');
  });

  it('gives the reason when the runs have no comparison, and compares with no older run', () => {
    const text = compare(pairState({ refused: 'Saved run has an error case.' })).text;
    expect(text).toContain('No comparison: Saved run has an error case.');
    expect(text).not.toContain('Compared');
    expect(text).not.toContain('run-saved');
  });

  it('shows the first line of a long refusal and the rest behind Details', () => {
    const refused = 'Saved run failed: Error: boom\nChild exit code: 1\nstack line';
    const text = compare(pairState({ refused })).text;
    const document = fragment(text);
    expect(document.textContent).toContain('No comparison: Saved run failed: Error: boom');
    expect(document.querySelector('details pre')?.textContent).toBe(
      'Child exit code: 1\nstack line',
    );
  });
});

describe('the saved side of the comparison', () => {
  // A time that is 10:15 on the local clock, in any time zone.
  const time = new Date(2026, 2, 4, 10, 15, 7).toISOString();

  function line(text: string): string | undefined {
    return fragment(text).querySelector('.saved-side')?.textContent ?? undefined;
  }

  it('says that the saved config ran now', () => {
    const state = pairState(undefined, { savedSide: { runId: 'new', time, reused: false } });
    expect(line(compare(state).text)).toBe('Saved config: ran now');
  });

  it('says which run it reused, by the local time that the run started', () => {
    const state = pairState(undefined, { savedSide: { runId: 'old', time, reused: true } });
    expect(line(compare(state).text)).toBe('Saved config: reused the run from 2026-03-04 10:15');
  });

  it('shows the time with a zero before a single digit', () => {
    const early = new Date(2026, 0, 2, 3, 4, 59).toISOString();
    const state = pairState(undefined, { savedSide: { runId: 'old', time: early, reused: true } });
    expect(line(compare(state).text)).toBe('Saved config: reused the run from 2026-01-02 03:04');
  });

  it('shows a time that it cannot read as it is, escaped and short', () => {
    const state = pairState(undefined, {
      savedSide: { runId: 'old', time: `${hostile}${'x'.repeat(500)}`, reused: true },
    });
    const text = compare(state).text;
    expect(text).not.toContain('<script>');
    expect(line(text)).toContain('<script>');
    expect(Buffer.byteLength(line(text) ?? '')).toBeLessThan(400);
  });

  it('is absent until the run of the saved config is found or completed, and when there is no pair', () => {
    expect(line(compare(pairState(undefined)).text)).toBeUndefined();
    expect(line(compare(pageState()).text)).toBeUndefined();
  });

  it('comes before the comparison', async () => {
    await withRecorder(async (record) => {
      const saved = await record({ time: '2026-11-01T10:00:00Z', script: PASS, config: SAVED });
      const changed = await record({ time: '2026-11-02T10:00:00Z', script: PASS, config: CHANGED });
      const state = pairState(compared(saved, changed), {
        savedSide: { runId: saved.runId, time: saved.time, reused: true },
      });
      const text = compare(state).text;
      expect(inOrder(order(text, ['Saved config: reused the run from', 'Gate passed.']))).toBe(
        true,
      );
    });
  });
});

describe('without a comparison', () => {
  const asked = 'No comparison was asked for.';
  const intro =
    'Run and compare runs your changes on the selected cases and compares them with the saved config.';

  it('says in one sentence what Run and compare does, before any run', () => {
    const text = compare(pageState()).text;
    expect(text).toContain(intro);
    expect(text).not.toContain(asked);
    expect(text).not.toContain('class="saved-side"');
  });

  it('says that a test file without cases must list them first', () => {
    const text = compare(discoveryState()).text;
    expect(text).toContain('Run and compare needs cases to select.');
    expect(text).toContain('Run without comparing first; it lists the cases.');
    expect(text).not.toContain(intro);
  });

  it('says that no comparison was asked for after Run without comparing', () => {
    const state = pageState({ singleRunRequested: true, events: [started('run-1', 'a', 1)] });
    const text = compare(state).text;
    expect(text).toContain(
      `${asked} Use Run and compare to compare your changes with the saved config.`,
    );
    expect(text).not.toContain(intro);
    expect(text).not.toContain('class="saved-side"');
  });

  it('says it while the run starts and when it failed before its first event', () => {
    const starting = pageState({ singleRunRequested: true, busy: 'run' });
    expect(compare(starting).text).toContain(asked);
    const failed = pageState({ singleRunRequested: true, error: 'Child exited unsuccessfully' });
    expect(failed.events).toEqual([]);
    expect(failed.headId).toBeUndefined();
    expect(compare(failed).text).toContain(asked);
    expect(compare(failed).text).not.toContain(intro);
  });

  it('says it for a test file as well', () => {
    expect(compare(discoveryState({ singleRunRequested: true })).text).toContain(asked);
  });

  it('leaves the words out when a comparison runs, whatever the flag says', () => {
    const state = { ...pairState(undefined), singleRunRequested: true };
    const text = compare(state).text;
    expect(text).not.toContain(asked);
    expect(text).not.toContain(intro);
  });
});
