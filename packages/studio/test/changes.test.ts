import { describe, expect, it } from 'vitest';
import { changeSummary, pageChanges, type SavedChanges } from '../src/page/changes-view.js';
import type { PageState } from '../src/page/page.js';
import { discoveryState, pageState, present, row } from './page-fixtures.js';

/** The saved config is `{ prompt: 'saved', retries: 1 }` and the saved cases are `a` and `b`. */
function changesOf(overrides: Partial<PageState>): SavedChanges {
  return present(pageChanges(pageState(overrides)), 'changes');
}

function withSaved(
  state: PageState,
  saved: { config?: Record<string, unknown>; cases?: PageState['cases'] },
): PageState {
  return { ...state, loaded: { ...present(state.loaded, 'loaded'), ...saved } };
}

const second = row('b', { text: 'second' });

describe('how your changes differ from the saved values', () => {
  describe('the config', () => {
    it('finds no change in the saved values', () => {
      const changes = changesOf({});
      expect([...changes.fields]).toEqual([]);
      expect(changes.marks).toEqual([undefined, undefined]);
      expect(changes.removed).toBe(0);
      expect(changeSummary(changes)).toBe('Same as saved');
    });

    it('names each field whose value differs', () => {
      const changes = changesOf({ config: { prompt: 'new', retries: 1 } });
      expect([...changes.fields]).toEqual(['prompt']);
      expect([...changesOf({ config: { prompt: 'new', retries: 2 } }).fields]).toEqual([
        'prompt',
        'retries',
      ]);
    });

    it('compares values, not the text that shows them', () => {
      const saved = { count: 1, flag: null, nested: { a: 1, b: [1, 2] } };
      const state = withSaved(pageState(), { config: saved });
      const same = { ...state, config: { count: 1, flag: null, nested: { b: [1, 2], a: 1 } } };
      expect(changeSummary(present(pageChanges(same), 'changes'))).toBe('Same as saved');
      const text = { ...state, config: { count: '1', flag: 'null', nested: { a: 1, b: [2, 1] } } };
      expect([...present(pageChanges(text), 'changes').fields]).toEqual([
        'count',
        'flag',
        'nested',
      ]);
    });

    it('sees a field that only one of the two configs has', () => {
      const state = withSaved(pageState({ config: { prompt: 'saved', extra: 1 } }), {
        config: { prompt: 'saved', old: 1 },
      });
      expect([...present(pageChanges(state), 'changes').fields].sort()).toEqual(['extra', 'old']);
    });
  });

  describe('the cases', () => {
    it('marks an edited case, and a new case, by id', () => {
      const changes = changesOf({ cases: [row('a', 'edited'), second, row('c')] });
      expect(changes.marks).toEqual(['edited', undefined, 'new']);
      expect(changes.removed).toBe(0);
    });

    it('counts a saved case that the page lacks as removed', () => {
      const changes = changesOf({ cases: [row('a', 'first')] });
      expect(changes.marks).toEqual([undefined]);
      expect(changes.removed).toBe(1);
      expect(changeSummary(changes)).toBe('0 config fields and 1 case changed from saved');
    });

    it('takes a renamed case for a new case and a removed case', () => {
      const changes = changesOf({ cases: [row('z', 'first'), second] });
      expect(changes.marks).toEqual(['new', undefined]);
      expect(changes.removed).toBe(1);
    });

    it('marks the rows in the order of the page, not of the saved cases', () => {
      const changes = changesOf({ cases: [second, row('a', 'first')] });
      expect(changes.marks).toEqual([undefined, undefined]);
      expect(changeSummary(changes)).toBe('Same as saved');
    });

    it('reads rows as the case validator does: a null value equals an absent one', () => {
      const changes = changesOf({
        cases: [
          row('a', 'first', { expected: null, metadata: null, skip: null, xfail: null }),
          second,
        ],
      });
      expect(changes.marks).toEqual([undefined, undefined]);
    });

    it.each([
      ['input', { input: 'other' }],
      ['expected', { expected: 'x' }],
      ['tags', { tags: ['x'] }],
      ['metadata', { metadata: { k: 1 } }],
      ['skip', { skip: 'known problem' }],
      ['xfail', { xfail: 'known' }],
    ])('sees a difference in %s', (_, extra) => {
      const changes = changesOf({ cases: [{ ...row('a', 'first'), ...extra }, second] });
      expect(changes.marks).toEqual(['edited', undefined]);
    });

    it('tells an input of 1 from an input of "1"', () => {
      const state = withSaved(pageState({ cases: [row('a', '1'), second] }), {
        cases: [row('a', 1), second],
      });
      expect(present(pageChanges(state), 'changes').marks).toEqual(['edited', undefined]);
    });

    it('leaves the rows of the page and of the saved cases as they are', () => {
      const state = pageState({ cases: [row('a', 'edited', { expected: null }), second] });
      const before = structuredClone({ cases: state.cases, loaded: state.loaded });
      pageChanges(state);
      expect({ cases: state.cases, loaded: state.loaded }).toEqual(before);
    });

    it('never differ when the cases cannot be edited', () => {
      const state = pageState({ cases: [row('a', 'edited')] });
      const readOnly = {
        ...state,
        loaded: { ...present(state.loaded, 'loaded'), casesEditable: false },
      };
      const changes = present(pageChanges(readOnly), 'changes');
      expect(changes.marks).toEqual([undefined]);
      expect(changes.removed).toBe(0);
    });

    it('handles a test file whose cases a first run has not listed yet', () => {
      const changes = present(pageChanges(discoveryState()), 'changes');
      expect(changes.marks).toEqual([]);
      expect(changes.removed).toBe(0);
      expect(changeSummary(changes)).toBe('Same as saved');
    });
  });

  it('is not known while the form is not valid, or before the studio loads', () => {
    const invalid = pageState({
      config: { prompt: 'new', retries: 1 },
      form: new URLSearchParams('trials=x'),
    });
    expect(pageChanges(invalid)).toBeUndefined();
    expect(pageChanges(pageState({ loaded: undefined }))).toBeUndefined();
  });
});

describe('the status line', () => {
  it('counts both parts whenever something changed, and says the same words for one and for many', () => {
    const summary = (overrides: Partial<PageState>) => changeSummary(changesOf(overrides));
    expect(summary({ config: { prompt: 'new', retries: 1 } })).toBe(
      '1 config field and 0 cases changed from saved',
    );
    expect(summary({ config: { prompt: 'new', retries: 2 } })).toBe(
      '2 config fields and 0 cases changed from saved',
    );
    expect(summary({ cases: [row('a', 'edited'), second] })).toBe(
      '0 config fields and 1 case changed from saved',
    );
    expect(summary({ cases: [row('a', 'edited')] })).toBe(
      '0 config fields and 2 cases changed from saved',
    );
  });

  it('counts the cases that are edited, new and removed together', () => {
    const changes = changesOf({
      config: { prompt: 'new', retries: 1 },
      cases: [row('a', 'edited'), row('c'), row('d')],
    });
    expect(changes.marks).toEqual(['edited', 'new', 'new']);
    expect(changes.removed).toBe(1);
    expect(changeSummary(changes)).toBe('1 config field and 4 cases changed from saved');
  });
});
