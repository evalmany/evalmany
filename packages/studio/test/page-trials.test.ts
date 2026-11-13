import { describe, expect, it } from 'vitest';
import {
  gridUpdates,
  type PageState,
  page,
  trajectoryPanel,
  workspaceUpdates,
} from '../src/page/page.js';
import { runNote, trials } from '../src/page/trials.js';
import {
  comparisonOf,
  completed,
  finished,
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
  return [...text.matchAll(/<div class="trial [^"]*" id="([^"]*)" hx-preserve>/g)].map(([, id]) =>
    present(id, 'id'),
  );
}

describe('Trials', () => {
  it('says that there are no trials yet, and shows no case', () => {
    const text = trials(pageState()).text;
    expect(text).toContain('No trials yet.');
    expect(text).not.toContain('case-card');
  });

  it('shows each case with its trials: the outcome and scores first, then output and trajectory in <details>', () => {
    const text = trials(ran()).text;
    const first = text.indexOf('<li class="case-card">');
    const card = text.slice(first, text.indexOf('<li class="case-card">', first + 1));
    const order = [
      '<p class="head"><strong>pass</strong>',
      '<ul class="scores">',
      '<summary>Output</summary>',
      '<summary>Trajectory: 1 model call, 1 step</summary>',
    ].map((part) => card.indexOf(part));
    expect(order.every((position) => position > -1)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(card).toContain('<strong>exact</strong> 1 pass');
    expect(card).toContain('<strong>fail</strong>');
    expect(card).toContain('trial 1');
    expect(card).toContain('trial 2');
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
    const output = present(/<pre class="clip">([^<]*)<\/pre>/.exec(text)?.[1], 'output');
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(2000);
    expect(output.endsWith('…')).toBe(true);
    const error = present(/<p class="error">([^<]*)<\/p>/.exec(text)?.[1], 'error');
    expect(error.startsWith('TimeoutError: zzz')).toBe(true);
    expect(Buffer.byteLength(error)).toBeLessThanOrEqual(400);
    const reason = present(/<li class="score fail">[^—]*— ([^<]*)<\/li>/.exec(text)?.[1], 'reason');
    expect(Buffer.byteLength(reason)).toBeLessThanOrEqual(300);
    expect(reason.endsWith('…')).toBe(true);
  });

  it('shows a string output as text and any other output as JSON, and no output without one', () => {
    const events = [
      ...finished('run-1', 'a', 1, 'pass', { output: 'two\nlines' }),
      ...finished('run-1', 'b', 1, 'pass', { output: { k: 1 } }),
    ];
    const text = trials(pageState({ events, runCases: rows })).text;
    expect(text).toContain('<pre class="clip">two\nlines</pre>');
    expect(text).toContain('<pre class="clip">{\n  &quot;k&quot;: 1\n}</pre>');
    const noOutput = [started('run-1', 'a', 1), completed('run-1', 'a', 1, 'pass')];
    expect(trials(pageState({ events: noOutput, runCases: rows })).text).not.toContain(
      '<summary>Output</summary>',
    );
  });

  it('shows a trial that has started as running, and keeps no block of it', () => {
    const events = [...finished('run-1', 'a', 1, 'pass'), started('run-1', 'a', 2)];
    const text = trials(pageState({ events, runCases: rows, busy: 'run' })).text;
    expect(text).toContain(
      '<div class="trial running"><p class="head"><strong>running</strong> <span class="muted">trial 2</span></p></div>',
    );
    expect(blockIds(text)).toHaveLength(1);
  });

  it('says Waiting for a case that has no trial while the run is active, and a dash after it', () => {
    const events = finished('run-1', 'a', 1, 'pass');
    expect(trials(pageState({ events, runCases: rows, busy: 'run' })).text).toContain(
      '<p class="muted">Waiting</p>',
    );
    expect(trials(pageState({ events, runCases: rows })).text).toContain('<p class="muted">—</p>');
    expect(trials(pageState({ events, runCases: rows })).text).not.toContain('Waiting');
  });

  it('lists a case that has trials but no row, as a run that listed its own cases does', () => {
    const events = finished('run-1', 'listed', 1, 'pass');
    const text = trials(pageState({ events, runCases: [] })).text;
    expect(text).toContain('<h3>listed ');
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
      const text = trials(ran()).text;
      const start = text.indexOf('id="trial-run-1-0-1"');
      const block = text.slice(start, text.indexOf('<div class="trial', start));
      expect(block).toContain('<summary>Output</summary>');
      expect(block).toContain('<summary>Trajectory: 1 model call, 1 step</summary>');
      expect(block).toContain('<div class="steps-box"><button type="button" hx-get="/trajectory?');
      expect(text.slice(text.lastIndexOf('<div class="trial', start), start)).toContain(
        '<div class="trial pass" ',
      );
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
      const cards = text.split('<li class="case-card">').slice(1);
      expect(cards).toHaveLength(2);
      for (const card of cards) {
        expect(card.indexOf('<h4>Saved config</h4>')).toBeGreaterThan(-1);
        expect(card.indexOf('<h4>Saved config</h4>')).toBeLessThan(
          card.indexOf('<h4>Your changes</h4>'),
        );
      }
      const first = present(cards[0], 'card');
      expect(first.indexOf('id="trial-saved-run-0-1"')).toBeLessThan(
        first.indexOf('id="trial-draft-run-0-1"'),
      );
      expect(first).toContain('<div class="trial fail"');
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
      expect(text).toContain(
        'hx-get="/trajectory?side=saved&amp;run=saved-run&amp;case=0&amp;trial=1&amp;from=0"',
      );
      expect(text).toContain(
        'hx-get="/trajectory?side=draft&amp;run=draft-run&amp;case=0&amp;trial=1&amp;from=0"',
      );
    });

    it('marks the cases that flipped, and only those', () => {
      const flips = [{ caseId: 'a', kind: 'regression', base: 'pass', head: 'fail' }];
      const text = trials(pair(comparisonOf(flips))).text;
      const [first, second] = text.split('<li class="case-card">').slice(1);
      expect(first).toContain('<span class="flip regression">pass → fail · regression</span>');
      expect(second).not.toContain('class="flip');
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
      const [first, second] = text.split('<li class="case-card">').slice(1);
      expect(present(first, 'card').split('<h4>Your changes</h4>')[1]).toContain('Waiting');
      expect(present(first, 'card').split('<h4>Your changes</h4>')[0]).toContain(
        'class="trial pass"',
      );
      expect(present(second, 'card').split('<h4>Saved config</h4>')[1]).toContain('Waiting');
    });

    it('does not say Waiting for the saved side once your changes run', () => {
      const saved = view('saved-run', rows, finished('saved-run', 'a', 1, 'pass'));
      const draft = view(undefined, rows, finished('draft-run', 'a', 1, 'pass'));
      const text = trials(pageState({ pair: { saved, draft }, busy: 'pair-draft' })).text;
      const second = present(text.split('<li class="case-card">')[2], 'card');
      expect(second.split('<h4>Your changes</h4>')[0]).toContain('—');
      expect(second.split('<h4>Your changes</h4>')[1]).toContain('Waiting');
    });

    it('offers the trial detail of each side that completed, named by the side', () => {
      const text = trials(pair()).text;
      expect(text).toContain(
        '<div id="report-link-saved"><button type="button" hx-get="/report-link?side=saved" hx-target="#report-link-saved" hx-swap="innerHTML">Prepare trial detail (saved config)</button></div>',
      );
      expect(text).toContain(
        '<div id="report-link-draft"><button type="button" hx-get="/report-link?side=draft" hx-target="#report-link-draft" hx-swap="innerHTML">Prepare trial detail (your changes)</button></div>',
      );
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
        '<div id="run-note"><p class="note">Last run — you changed the config or the cases after it.</p></div>',
      );
      expect(trials(ran()).text).toContain('<div id="run-note"></div>');
    });

    it('says nothing when there is no run to be stale, and for a pair as well as for a run', () => {
      expect(runNote(pageState({ runStale: true })).text).toBe('<div id="run-note"></div>');
      const saved = view('s', rows, finished('s', 'a', 1, 'pass'));
      const draft = view('d', rows, finished('d', 'a', 1, 'pass'));
      expect(runNote(pageState({ runStale: true, pair: { saved, draft } })).text).toContain(
        'Last run — you changed the config or the cases after it.',
      );
    });

    it('swaps itself out of band when a change in the form sends it', () => {
      expect(runNote(ran({ runStale: true }), true).text).toMatch(
        /^<div id="run-note" hx-swap-oob="outerHTML">/,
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
      expect(trials(ran()).text).toContain(
        '<div id="report-link"><button type="button" hx-get="/report-link"',
      );
      expect(trials(ran({ headId: undefined })).text).not.toContain('report-link');
    });
  });
});

describe('the polling answers', () => {
  const sentinel = (busy: string) =>
    `<div id="poll" hx-get="/grid?busy=${busy}&amp;version=0" hx-trigger="every 1s" hx-swap="outerHTML"></div>`;
  const parts = ['id="controls"', 'id="summary"', 'id="status"', 'id="compare"', 'id="save"'];

  it.each(['run', 'pair-saved', 'pair-draft'] as const)(
    'send Trials and the next poll while a %s action runs, and nothing else',
    (busy) => {
      const text = gridUpdates(ran({ busy }), busy);
      expect(text).toContain(sentinel(busy));
      expect(text).toContain('<section id="grid" hx-swap-oob="outerHTML">');
      for (const part of parts) expect(text).not.toContain(part);
    },
  );

  it.each(['save', 'load'] as const)(
    'send only the next poll while a %s action runs, so that Trials is not replaced',
    (busy) => {
      const text = gridUpdates(ran({ busy }), busy);
      expect(text).toBe(sentinel(busy));
    },
  );

  it('name the phase that the page shows in the next poll, so that the next answer can tell a change', () => {
    for (const busy of ['run', 'pair-saved', 'pair-draft', 'save', 'load'] as const) {
      expect(gridUpdates(ran({ busy }), busy)).toContain(
        `hx-get="/grid?busy=${busy}&amp;version=0"`,
      );
      expect(page('t', ran({ busy }))).toContain(`hx-get="/grid?busy=${busy}&amp;version=0"`);
    }
  });

  describe('a change of phase', () => {
    const side = { runId: 'saved-run', time: '2026-03-04T10:15:00.000Z' };
    const pair = (busy: 'pair-saved' | 'pair-draft', reused: boolean) =>
      pageState({
        busy,
        pair: {
          saved: view('saved-run', rows, []),
          draft: view(undefined, rows, []),
          ...(busy === 'pair-draft' && { savedSide: { ...side, reused } }),
        },
      });

    it('sends the status and the comparison once, with the new sentinel', () => {
      const text = gridUpdates(pair('pair-draft', false), 'pair-saved');
      expect(text).toContain(sentinel('pair-draft'));
      expect(text).toContain(
        '<div id="status" hx-swap-oob="innerHTML"><p>Running your changes (2 of 2)…</p></div>',
      );
      expect(text).toContain('<section id="compare" hx-swap-oob="outerHTML">');
      expect(text).toContain('Saved config: ran now');
      expect(text).toContain('<section id="grid" hx-swap-oob="outerHTML">');
      for (const part of ['id="controls"', 'id="summary"', 'id="save"']) {
        expect(text).not.toContain(part);
      }
    });

    it('says that one run goes on when the saved config is reused', () => {
      const text = gridUpdates(pair('pair-draft', true), 'pair-saved');
      expect(text).toContain(
        '<div id="status" hx-swap-oob="innerHTML"><p>Running your changes…</p></div>',
      );
      expect(text).toContain('Saved config: reused the run from');
    });

    it('is not sent again while the phase stays the same, and not without a phase to compare', () => {
      for (const shown of ['pair-draft', undefined, null]) {
        const text = gridUpdates(pair('pair-draft', false), shown);
        expect(text).not.toContain('id="status"');
        expect(text).not.toContain('id="compare"');
      }
    });
  });

  it('end with the action: no sentinel, and the parts that the action changed', () => {
    const text = gridUpdates(ran(), 'run');
    expect(text).not.toContain('id="poll"');
    expect(text).not.toContain('hx-trigger');
    expect(text).toContain('<section id="grid" hx-swap-oob="outerHTML">');
    for (const part of parts) expect(text).toContain(part);
    expect(text).toContain('id="controls" hx-swap-oob="outerHTML"');
    expect(text).toContain('id="status" hx-swap-oob="innerHTML"');
  });

  it('are the only polling in the page: the sentinel is in Results while an action runs', () => {
    for (const [text, busy] of [
      [page('t', ran({ busy: 'run' })), 'run'],
      [workspaceUpdates(ran({ busy: 'save' })), 'save'],
    ] as const) {
      expect(text.match(/hx-trigger="every 1s"/g)).toHaveLength(1);
      expect(text.indexOf(sentinel(busy))).toBeGreaterThan(text.indexOf('id="results"'));
    }
    expect(page('t', ran())).not.toContain('every 1s');
  });

  it('poll the workspace, and nothing else, while the studio file loads', () => {
    const loading = pageState({ loaded: undefined, busy: 'load' });
    const text = page('t', loading);
    expect(text.match(/hx-trigger="every 1s"/g)).toHaveLength(1);
    expect(text).toContain(
      '<div id="workspace" hx-get="/workspace" hx-trigger="every 1s" hx-swap="outerHTML">',
    );
    expect(text).toContain('Loading studio…');
    const failed = page('t', pageState({ loaded: undefined, error: 'no file' }));
    expect(failed).not.toContain('every 1s');
    expect(failed).toContain('The studio file did not load.');
  });
});

describe('the All steps panel of the page', () => {
  const query = (side: string, caseIndex = '0', trial = '1', from = '0', run = 'run-1') =>
    new URLSearchParams({ side, run, case: caseIndex, trial, from });

  it('finds the trial of a run, and refuses what the run did not record', () => {
    const state = ran();
    const panel = trajectoryPanel(state, query('single'));
    expect(panel).toContain('<ol class="steps all" start="1">');
    expect(panel).toContain('<strong>m</strong>');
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
    expect(trajectoryPanel(replaced, query('single', '0', '1', '0', 'previous'))).toBe(
      '<p>This run is no longer shown; reopen the steps.</p>',
    );
    expect(trajectoryPanel(ran(), oldLink)).toBe(
      '<p>This run is no longer shown; reopen the steps.</p>',
    );
    expect(trajectoryPanel(pageState(), oldLink)).toBe(
      '<p>This run is no longer shown; reopen the steps.</p>',
    );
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
