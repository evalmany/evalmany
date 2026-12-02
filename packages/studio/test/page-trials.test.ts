import type { TrialkitEvent } from '@trialkit/core';
import { createSuiteScopes, createTestSuite } from '@trialkit/core/adapter';
import { describe, expect, it } from 'vitest';
import { type PageState, trajectoryPanel } from '../src/page/page.js';
import { runNote, trials } from '../src/page/trials.js';
import {
  comparisonOf,
  completed,
  finished,
  fragment,
  modelSpan,
  pageState,
  present,
  row,
  started,
  view,
} from './page-fixtures.js';

const rows = [row('a', 'first'), row('b', 'second')];

/** A page state that shows one finished run of the cases `a` and `b`. */
function ran(overrides: Partial<PageState> = {}, runId = 'run-1'): PageState {
  const events = [
    ...finished(runId, 'a', 1, 'pass', { spans: [modelSpan('m')] }),
    ...finished(runId, 'a', 2, 'fail'),
    ...finished(runId, 'b', 1, 'pass'),
  ];
  return pageState({ events, runCases: rows, headId: runId, ...overrides });
}

function blockIds(text: string): string[] {
  return [...fragment(text).querySelectorAll('.trial[hx-preserve]')].map((element) => element.id);
}

describe('Trials', () => {
  it('says that there are no trials yet, and shows no case', () => {
    const text = trials(pageState()).text;
    expect(text).toContain('No trials yet.');
    expect(text).not.toContain('case-card');
  });

  it('shows each case with its trials: the outcome and scores first, then output and trajectory in <details>', () => {
    const text = trials(ran()).text;
    const card = present(fragment(text).querySelector('.case-card'), 'case card');
    const elements = [...card.querySelectorAll('.head, .scores, summary')];
    const order = elements.map((element) => element.textContent);
    expect(order[0]).toContain('pass');
    expect(order[1]).toContain('exact');
    expect(order[2]).toBe('Output');
    expect(order[3]).toBe('Trajectory: 1 model call, 1 step');
    expect(card.textContent).toContain('exact 1 pass');
    expect(card.textContent).toContain('fail');
    expect(card.textContent).toContain('trial 1');
    expect(card.textContent).toContain('trial 2');
  });

  it('says that a trial without spans has no trajectory recorded', () => {
    const text = trials(ran()).text;
    expect(text.match(/No trajectory recorded/g)).toHaveLength(2);
  });

  it('clips the output, the reason of a score and the error of a trial', () => {
    const long = 'z'.repeat(9000);
    const events = finished('run-1', 'a', 1, 'error', {
      output: long,
      error: { name: 'TimeoutError', message: long },
      scores: [{ name: 's', version: '1', value: 0, pass: false, reason: long }],
    });
    const text = trials(pageState({ events, runCases: rows })).text;
    const document = fragment(text);
    const output = present(document.querySelector('.clip')?.textContent, 'output');
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(2000);
    expect(output.endsWith('…')).toBe(true);
    const error = present(document.querySelector('.trial .error')?.textContent, 'error');
    expect(error.startsWith('TimeoutError: zzz')).toBe(true);
    expect(Buffer.byteLength(error)).toBeLessThanOrEqual(400);
    const reason = present(
      document.querySelector('.score.fail')?.textContent?.split('— ')[1],
      'reason',
    );
    expect(Buffer.byteLength(reason)).toBeLessThanOrEqual(300);
    expect(reason.endsWith('…')).toBe(true);
  });

  it('shows a string output as text and any other output as JSON, and no output without one', () => {
    const events = [
      ...finished('run-1', 'a', 1, 'pass', { output: 'two\nlines' }),
      ...finished('run-1', 'b', 1, 'pass', { output: { k: 1 } }),
    ];
    const text = trials(pageState({ events, runCases: rows })).text;
    expect(
      [...fragment(text).querySelectorAll('.clip')].map((element) => element.textContent),
    ).toEqual(['two\nlines', '{\n  "k": 1\n}']);
    const noOutput = [started('run-1', 'a', 1), completed('run-1', 'a', 1, 'pass')];
    const summaries = fragment(
      trials(pageState({ events: noOutput, runCases: rows })).text,
    ).querySelectorAll('summary');
    expect([...summaries].map((element) => element.textContent)).not.toContain('Output');
  });

  it('does not display an output from a malformed run attachment', () => {
    const events = finished('run-1', 'a', 1, 'pass').map((event) =>
      event.type === 'AttachmentAdded' ? { ...event, value: { output: 'not a task call' } } : event,
    );
    const text = trials(pageState({ events, runCases: rows })).text;
    expect(text).toContain('exact');
    expect(text).not.toContain('not a task call');
  });

  it('shows a trial that has started as running, and keeps no block of it', () => {
    const events = [...finished('run-1', 'a', 1, 'pass'), started('run-1', 'a', 2)];
    const text = trials(pageState({ events, runCases: rows, busy: 'run' })).text;
    expect(fragment(text).querySelector('.trial.running')?.textContent).toContain(
      'running trial 2',
    );
    expect(blockIds(text)).toHaveLength(1);
  });

  it('ends a skipped attempt on CaseCompleted and keeps its reason without inventing a trial', async () => {
    const events: TrialkitEvent[] = [];
    const suite = createTestSuite(
      'skips',
      {
        task: (_input: null, ctx) => ctx.skip('ticket unavailable'),
        reporters: [
          {
            onEvent: (event) => {
              events.push(event);
            },
          },
        ],
      },
      (evalIt) =>
        evalIt('a', async ({ run }) => {
          await run(null);
        }),
    );
    await suite.testsFor(createSuiteScopes()(undefined))[0]?.run();
    const last = events.findIndex((event) => event.type === 'CaseCompleted');
    expect(last).toBeGreaterThan(0);
    const before = trials(
      pageState({ events: events.slice(0, last), runCases: [row('a')], busy: 'run' }),
    ).text;
    expect(before).toContain('class="trial running"');
    const ended = trials(pageState({ events, runCases: [row('a')], busy: 'run' })).text;
    expect(ended).not.toContain('class="trial running"');
    expect(ended).toContain('ticket unavailable');
    expect(ended).toContain('attempt 1');
    await expect(suite.close()).rejects.toThrow('no case ran to a verdict');
    expect(events.some((event) => event.type === 'TrialCompleted')).toBe(false);
    const terminal = trials(pageState({ events, runCases: [row('a')] })).text;
    expect(terminal).not.toContain('class="trial running"');
    expect(terminal).toContain('ticket unavailable');
    const withoutCaseEnd = events.filter((event) => event.type !== 'CaseCompleted');
    const stopped = trials(
      pageState({ events: withoutCaseEnd, runCases: [row('a')], busy: 'run' }),
    ).text;
    expect(stopped).not.toContain('class="trial running"');
    expect(stopped).toContain('ended');
  });

  it('says Waiting for a case that has no trial while the run is active, and a dash after it', () => {
    const events = finished('run-1', 'a', 1, 'pass');
    expect(trials(pageState({ events, runCases: rows, busy: 'run' })).text).toContain('Waiting');
    expect(trials(pageState({ events, runCases: rows })).text).toContain('—');
    expect(trials(pageState({ events, runCases: rows })).text).not.toContain('Waiting');
  });

  it('lists a case that has trials but no row, as a run that listed its own cases does', () => {
    const events = finished('run-1', 'listed', 1, 'pass');
    const text = trials(pageState({ events, runCases: [] })).text;
    expect(fragment(text).querySelector('h3')?.textContent).toContain('listed');
    expect(blockIds(text)).toHaveLength(1);
  });

  describe('the blocks that htmx keeps while the page polls', () => {
    it('have unique ids that name the run, the case and the trial', () => {
      const ids = blockIds(trials(ran()).text);
      expect(ids).toEqual(['trial-run-1-0-1', 'trial-run-1-0-2', 'trial-run-1-1-1']);
      expect(new Set(ids).size).toBe(ids.length);
    });

    it('keep their id when the run goes on, so that an open <details> stays open', () => {
      const early = ran({ events: finished('run-1', 'a', 1, 'pass'), runCases: rows });
      const later = ran();
      const before = blockIds(trials(early).text);
      expect(before).toHaveLength(1);
      expect(blockIds(trials(later).text)).toContain(present(before[0], 'id'));
    });

    it('differ between runs, so that a block of an earlier run is never kept for a later one', () => {
      const one = blockIds(trials(ran({}, 'run-1')).text);
      const two = blockIds(trials(ran({}, 'run-2')).text);
      expect(one.filter((id) => two.includes(id))).toEqual([]);
    });

    it('use only safe characters, whatever the run id is', () => {
      const ids = blockIds(trials(ran({}, 'run"><b onclick=x> \'')).text);
      expect(ids).toHaveLength(3);
      for (const id of ids) expect(id).toMatch(/^[\w-]+$/);
    });

    it('hold the output, the trajectory and the "All steps" container, so that they stay with the block', () => {
      const block = present(
        fragment(trials(ran()).text).querySelector('#trial-run-1-0-1'),
        'trial block',
      );
      expect([...block.querySelectorAll('summary')].map((element) => element.textContent)).toEqual(
        expect.arrayContaining(['Output', 'Trajectory: 1 model call, 1 step']),
      );
      expect(block.querySelector('.steps-box button')?.textContent).toContain('All steps');
      expect(block.classList.contains('pass')).toBe(true);
    });
  });

  describe('a pair', () => {
    function pair(comparison?: NonNullable<PageState['pair']>['comparison']): PageState {
      const saved = view('saved-run', rows, [
        ...finished('saved-run', 'a', 1, 'pass'),
        ...finished('saved-run', 'b', 1, 'pass'),
      ]);
      const draft = view('draft-run', rows, [
        ...finished('draft-run', 'a', 1, 'fail'),
        ...finished('draft-run', 'b', 1, 'pass'),
      ]);
      return pageState({ pair: { saved, draft, comparison } });
    }

    it('shows the saved config and your changes side by side in the card of each case', () => {
      const text = trials(pair()).text;
      const cards = [...fragment(text).querySelectorAll('.case-card')];
      expect(cards).toHaveLength(2);
      for (const card of cards) {
        expect([...card.querySelectorAll('h4')].map((element) => element.textContent)).toEqual([
          'Saved config',
          'Your changes',
        ]);
      }
      const first = present(cards[0], 'card');
      expect([...first.querySelectorAll('.trial')].map((element) => element.id)).toEqual([
        'trial-saved-run-0-1',
        'trial-draft-run-0-1',
      ]);
      expect(first.querySelector('.trial.fail')).not.toBeNull();
    });

    it('asks for the steps of the side that a trial belongs to', () => {
      const saved = view(
        'saved-run',
        rows,
        finished('saved-run', 'a', 1, 'pass', { spans: [modelSpan('m')] }),
      );
      const draft = view(
        'draft-run',
        rows,
        finished('draft-run', 'a', 1, 'pass', { spans: [modelSpan('m')] }),
      );
      const text = trials(pageState({ pair: { saved, draft } })).text;
      const paths = [...fragment(text).querySelectorAll('button[hx-get]')].map((element) =>
        element.getAttribute('hx-get'),
      );
      expect(paths).toContain('/trajectory?side=saved&run=saved-run&case=0&trial=1&from=0');
      expect(paths).toContain('/trajectory?side=draft&run=draft-run&case=0&trial=1&from=0');
    });

    it('marks the cases that flipped, and only those', () => {
      const flips = [{ caseId: 'a', kind: 'regression', base: 'pass', head: 'fail' }];
      const text = trials(pair(comparisonOf(flips))).text;
      const [first, second] = fragment(text).querySelectorAll('.case-card');
      expect(first?.querySelector('.flip')?.textContent).toBe('pass → fail · regression');
      expect(second?.querySelector('.flip')).toBeNull();
    });

    it.each([[undefined], [{ refused: 'Saved run stopped early.' }]])(
      'marks no flip when the comparison is %j',
      (comparison) => {
        expect(trials(pair(comparison)).text).not.toContain('class="flip');
      },
    );

    it('says Waiting for a side that has not started, and shows the side that has', () => {
      const saved = view(undefined, rows, finished('saved-run', 'a', 1, 'pass'));
      const draft = view(undefined, rows, []);
      const text = trials(pageState({ pair: { saved, draft }, busy: 'pair-saved' })).text;
      const [first, second] = fragment(text).querySelectorAll('.case-card');
      expect(first?.querySelectorAll('.side')[1]?.textContent).toContain('Waiting');
      expect(first?.querySelectorAll('.side')[0]?.querySelector('.trial.pass')).not.toBeNull();
      expect(second?.querySelectorAll('.side')[0]?.textContent).toContain('Waiting');
    });

    it('does not say Waiting for the saved side once your changes run', () => {
      const saved = view('saved-run', rows, finished('saved-run', 'a', 1, 'pass'));
      const draft = view(undefined, rows, finished('draft-run', 'a', 1, 'pass'));
      const text = trials(pageState({ pair: { saved, draft }, busy: 'pair-draft' })).text;
      const second = present(fragment(text).querySelectorAll('.case-card')[1], 'card');
      expect(second.querySelectorAll('.side')[0]?.textContent).toContain('—');
      expect(second.querySelectorAll('.side')[1]?.textContent).toContain('Waiting');
    });

    it('offers the trial detail of each side that completed, named by the side', () => {
      const text = trials(pair()).text;
      const labels = [...fragment(text).querySelectorAll('button')].map(
        (element) => element.textContent,
      );
      expect(labels).toContain('Prepare trial detail (saved config)');
      expect(labels).toContain('Prepare trial detail (your changes)');
      const saved = view(undefined, rows, finished('saved-run', 'a', 1, 'pass'));
      const draft = view('draft-run', rows, finished('draft-run', 'a', 1, 'pass'));
      const partial = trials(pageState({ pair: { saved, draft } })).text;
      expect(partial).not.toContain('report-link-saved');
      expect(partial).toContain('report-link-draft');
    });
  });

  describe('the notes', () => {
    it('says that you changed the config or the cases after the run that it shows', () => {
      expect(trials(ran({ runStale: true })).text).toContain(
        'Last run — you changed the config or the cases after it.',
      );
      expect(fragment(trials(ran()).text).querySelector('#run-note')?.textContent).toBe('');
    });

    it('says nothing when there is no run to be stale, and for a pair as well as for a run', () => {
      expect(fragment(runNote(pageState({ runStale: true })).text).textContent).toBe('');
      const saved = view('s', rows, finished('s', 'a', 1, 'pass'));
      const draft = view('d', rows, finished('d', 'a', 1, 'pass'));
      expect(runNote(pageState({ runStale: true, pair: { saved, draft } })).text).toContain(
        'Last run — you changed the config or the cases after it.',
      );
    });

    it('says that the token budget is not enforced only when trials finished and none reported usage', () => {
      const text = 'No trial reported usage; the token budget is not enforced.';
      expect(trials(pageState()).text).not.toContain(text);
      expect(
        trials(pageState({ events: [started('r', 'a', 1)], runCases: rows })).text,
      ).not.toContain(text);
      expect(trials(ran()).text).toContain(text);
      const used = finished('run-1', 'a', 1, 'pass', {
        usage: { inputTokens: 1, outputTokens: 2 },
      });
      expect(trials(pageState({ events: used, runCases: rows })).text).not.toContain(text);
    });

    it('says what a run cost in calls does not include, near the trials', () => {
      expect(trials(pageState()).text).toContain(
        'A config change can change the policy. Scorers and judges can make additional calls.',
      );
    });

    it('offers the trial detail of a run that completed, and of no other', () => {
      expect(fragment(trials(ran()).text).querySelector('#report-link button')?.textContent).toBe(
        'Prepare trial detail',
      );
      expect(trials(ran({ headId: undefined })).text).not.toContain('report-link');
    });
  });
});

describe('the All steps panel of the page', () => {
  const query = (side: string, caseIndex = '0', trial = '1', from = '0', run = 'run-1') =>
    new URLSearchParams({ side, run, case: caseIndex, trial, from });

  it('finds the trial of a run, and refuses what the run did not record', () => {
    const state = ran();
    const panel = trajectoryPanel(state, query('single'));
    const document = fragment(present(panel, 'steps panel'));
    expect(document.querySelector('ol')?.getAttribute('start')).toBe('1');
    expect(document.querySelector('strong')?.textContent).toBe('m');
    expect(trajectoryPanel(state, query('single', '0', '2'))).toBeUndefined(); // no spans
    expect(trajectoryPanel(state, query('single', '2'))).toBeUndefined();
    expect(trajectoryPanel(state, query('single', '0', '9'))).toBeUndefined();
    expect(trajectoryPanel(state, query('single', '0', '1', '1'))).toBeUndefined(); // one step only
    expect(trajectoryPanel(state, new URLSearchParams('side=single'))).toBeUndefined();
  });

  it('uses the displayed case positions, not the order in which trials completed', () => {
    const events = [
      ...finished('r', 'b', 1, 'pass', { spans: [modelSpan('from-b')] }),
      ...finished('r', 'a', 1, 'pass', { spans: [modelSpan('from-a')] }),
    ];
    const state = pageState({ events, runCases: rows });
    const grid = trials(state).text;
    expect(grid).toContain('side=single&amp;run=r&amp;case=0&amp;trial=1&amp;from=0');
    expect(grid).toContain('side=single&amp;run=r&amp;case=1&amp;trial=1&amp;from=0');
    expect(trajectoryPanel(state, query('single', '0', '1', '0', 'r'))).toContain('from-a');
    expect(trajectoryPanel(state, query('single', '1', '1', '0', 'r'))).toContain('from-b');
  });

  it('keeps discovered case positions as later events arrive', () => {
    const first = finished('r', 'b', 1, 'pass', { spans: [modelSpan('from-b')] });
    const later = [...first, ...finished('r', 'a', 1, 'pass', { spans: [modelSpan('from-a')] })];
    const before = pageState({ events: first, runCases: [row('b')] });
    const after = pageState({ events: later, runCases: [row('b'), row('a')] });
    expect(trajectoryPanel(before, query('single', '0', '1', '0', 'r'))).toContain('from-b');
    expect(trajectoryPanel(after, query('single', '0', '1', '0', 'r'))).toContain('from-b');
    expect(trajectoryPanel(after, query('single', '1', '1', '0', 'r'))).toContain('from-a');
  });

  it('uses the active events before the run completes and refuses a replaced run', () => {
    const events = finished('r', 'a', 1, 'pass', { spans: [modelSpan('active')] });
    const active = pageState({ events, runCases: rows, headId: undefined, busy: 'run' });
    const oldLink = query('single', '0', '1', '0', 'r');
    expect(trajectoryPanel(active, oldLink)).toContain('active');
    const replaced = pageState({ events, runCases: rows, headId: 'previous', busy: 'run' });
    expect(trajectoryPanel(replaced, oldLink)).toContain('active');
    for (const panel of [
      trajectoryPanel(replaced, query('single', '0', '1', '0', 'previous')),
      trajectoryPanel(ran(), oldLink),
      trajectoryPanel(pageState(), oldLink),
    ]) {
      expect(fragment(present(panel, 'replaced panel')).textContent).toBe(
        'This run is no longer shown; reopen the steps.',
      );
    }
  });

  it('refuses a trial that has started but has not completed', () => {
    const state = pageState({ events: [started('r', 'a', 1)], runCases: rows });
    expect(trajectoryPanel(state, query('single', '0', '1', '0', 'r'))).toBeUndefined();
  });

  it('reads the events of the side that the query names, in a pair, and of no side that is not there', () => {
    const saved = view(
      's',
      rows,
      finished('s', 'a', 1, 'pass', { spans: [modelSpan('from-saved')] }),
    );
    const draft = view(
      'd',
      rows,
      finished('d', 'a', 1, 'pass', { spans: [modelSpan('from-draft')] }),
    );
    const state = pageState({ pair: { saved, draft } });
    expect(trajectoryPanel(state, query('saved', '0', '1', '0', 's'))).toContain('from-saved');
    expect(trajectoryPanel(state, query('draft', '0', '1', '0', 'd'))).toContain('from-draft');
    expect(trajectoryPanel(state, query('saved', '0', '1', '0', 'd'))).toContain(
      'This run is no longer shown',
    );
    expect(trajectoryPanel(state, query('draft', '0', '1', '0', 's'))).toContain(
      'This run is no longer shown',
    );
    expect(trajectoryPanel(state, query('single'))).toContain('This run is no longer shown');
    expect(trajectoryPanel(ran(), query('draft'))).toContain('This run is no longer shown');
  });
});
