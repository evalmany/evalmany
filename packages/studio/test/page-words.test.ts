import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  draftUpdates,
  gridUpdates,
  type PageState,
  page,
  workspaceUpdates,
} from '../src/page/page.js';
import { comparisonOf, discoveryState, finished, pageState, row, view } from './page-fixtures.js';

/** What a person reads or hears on the page: its text, and the attributes that name a control. */
function words(markup: string): string {
  const named = [...markup.matchAll(/\s(?:aria-label|title|alt|placeholder)="([^"]*)"/g)].map(
    ([, value]) => value,
  );
  return [markup.replace(/<[^>]*>/g, ' '), ...named].join(' ');
}

const rows = [row('a', 'first'), row('b', 'second')];
const side = { runId: 's', time: '2026-03-04T10:15:00.000Z' };
const regression = {
  cases: ['a'],
  errored: [],
  checks: [],
  trialPassRate: false,
  stoppedEarly: false,
};

function pairOf(
  overrides: Partial<NonNullable<PageState['pair']>>,
  state: Partial<PageState> = {},
) {
  const saved = view('s', rows, finished('s', 'a', 1, 'pass'));
  const draft = view('d', rows, finished('d', 'a', 1, 'fail'));
  return pageState({ pair: { saved, draft, ...overrides }, ...state });
}

const edited = { config: { prompt: 'edited', retries: 2 }, cases: [row('a', 'edited'), row('c')] };
const flip = { caseId: 'a', kind: 'regression', base: 'pass', head: 'fail' };

const states: [string, PageState][] = [
  ['a loaded studio', pageState()],
  ['changes in the config and the cases', pageState({ ...edited, reusableSavedRun: true })],
  ['changes that wait for a run', pageState({ ...edited, canSave: false })],
  ['a form that is not valid', pageState({ form: new URLSearchParams('trials=x') })],
  ['a test file before its first run', discoveryState()],
  [
    'a run without comparing',
    pageState({
      singleRunRequested: true,
      events: finished('r', 'a', 1, 'pass'),
      runCases: rows,
      headId: 'r',
      runStale: true,
    }),
  ],
  [
    'a run without comparing that failed at once',
    pageState({ singleRunRequested: true, error: 'x' }),
  ],
  ['a comparison that waits', pairOf({}, { busy: 'pair-saved' })],
  [
    'a comparison that reuses a run',
    pairOf({ savedSide: { ...side, reused: true } }, { busy: 'pair-draft' }),
  ],
  ['a comparison that ran the saved config', pairOf({ savedSide: { ...side, reused: false } })],
  [
    'a finished comparison',
    pairOf({ savedSide: { ...side, reused: true }, comparison: comparisonOf([flip], regression) }),
  ],
  [
    'a comparison that was refused',
    pairOf({ comparison: { refused: 'The saved config run failed.' } }),
  ],
  ['a studio that did not load', pageState({ loaded: undefined, error: 'no file' })],
  ['a studio that loads', pageState({ loaded: undefined, busy: 'load' })],
  ...(['load', 'run', 'pair-saved', 'pair-draft', 'save'] as const).map(
    (busy): [string, PageState] => [`a ${busy} action`, pageState({ busy, runStale: true })],
  ),
];

describe('the words of the page', () => {
  it.each(states)('never say draft: %s', (_, state) => {
    const fragments = [
      page('token', state),
      workspaceUpdates(state),
      gridUpdates(state),
      gridUpdates(state, 'other'),
      draftUpdates(state, false),
      draftUpdates(state, true),
    ];
    for (const fragment of fragments) expect(words(fragment)).not.toMatch(/draft/i);
  });

  it('read each part of the markup, so that this check can fail', () => {
    const markup =
      '<p title="a draft">Your <b>draft</b></p><button aria-label="Run draft">x</button>';
    expect(words(markup)).toMatch(/draft/);
    expect(words('<p hx-post="/draft" id="draft-1" class="draft">Same</p>')).not.toMatch(/draft/);
  });

  it('are the same in the README: it says draft only in the names of the test file API', async () => {
    const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
    const names = ['studioDraft', '@trialkit/studio/draft', 'TRIALKIT_STUDIO_DRAFT'];
    for (const name of names) expect(readme).toContain(name);
    const prose = names.reduce((text, name) => text.replaceAll(name, ''), readme);
    expect(prose.match(/.{0,30}draft.{0,30}/gi)).toBeNull();
  });
});
