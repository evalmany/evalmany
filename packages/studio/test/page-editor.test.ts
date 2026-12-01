import { describe, expect, it, vi } from 'vitest';
import { pageChanges } from '../src/page/changes-view.js';
import { editor as renderEditor, caseList as renderList } from '../src/page/editor.js';
import { type PageState, page } from '../src/page/page.js';
import { discoveryState, fragment, hostile, pageState, present, row } from './page-fixtures.js';

/** The case rows and the editor of a page state, with what changed from the saved values. */
function caseList(state: PageState) {
  return renderList(state, pageChanges(state));
}

function editor(state: PageState) {
  return renderEditor(state, pageChanges(state));
}

function rows(text: string): HTMLLIElement[] {
  return [...fragment(text).querySelectorAll<HTMLLIElement>('li.case')];
}

function withCases(cases: PageState['cases'], overrides: Partial<PageState> = {}): PageState {
  return pageState({ cases, selected: cases.map((_, index) => index), ...overrides });
}

/** What the note under the config field `index` says. */
function note(text: string, index: number): string {
  return (
    present(fragment(text).querySelector(`#config-note-${index}`), `note ${index}`).textContent ??
    ''
  );
}

/** The badge of the case row `index`: its text, and its classes. */
function badge(text: string, index: number): { text: string; classes: string } {
  const element = present(fragment(text).querySelector(`#case-badge-${index}`), `badge ${index}`);
  return { text: element.textContent ?? '', classes: [...element.classList].sort().join(' ') };
}

function summaryLine(text: string): string {
  return (
    present(fragment(text).querySelector('#changes-summary'), 'summary line').textContent ?? ''
  );
}

function isDisabled(tag: HTMLButtonElement): boolean {
  return tag.disabled;
}

function resetTag(text: string): HTMLButtonElement {
  return present(fragment(text).querySelector<HTMLButtonElement>('#reset'), 'Reset');
}

/** The page state with the saved config as it is, and a config value changed. */
function withConfig(config: Record<string, unknown>, overrides: Partial<PageState> = {}) {
  return pageState({ config, ...overrides });
}

describe('the case rows', () => {
  it('show a checkbox, the id and a short input, with the editor closed', () => {
    const [first, second] = rows(caseList(pageState()).text);
    expect(first?.querySelector<HTMLInputElement>('input[name="selected"]')?.checked).toBe(true);
    expect(first?.querySelector('.case-id')?.textContent).toBe('a');
    expect(first?.querySelector('.excerpt')?.textContent).toBe('first');
    expect(second?.querySelector('.excerpt')?.textContent).toBe('{"text":"second"}');
    for (const item of [first, second]) {
      expect(item?.querySelector('details summary')).not.toBeNull();
      expect(item?.querySelector<HTMLDetailsElement>('details')?.open).toBe(false);
    }
  });

  it('check only the selected cases', () => {
    const text = caseList(pageState({ selected: [1] })).text;
    expect(rows(text)[0]?.querySelector<HTMLInputElement>('input[name="selected"]')?.checked).toBe(
      false,
    );
    expect(rows(text)[1]?.querySelector<HTMLInputElement>('input[name="selected"]')?.checked).toBe(
      true,
    );
  });

  it('reads a sparse invalid-form selection once per render', () => {
    const form = new URLSearchParams([
      ['selected', '1'],
      ['selected', '3'],
    ]);
    const getAll = vi.spyOn(form, 'getAll');
    const state = withCases(
      Array.from({ length: 5 }, (_, index) => row(String(index))),
      { form },
    );
    const document = fragment(renderList(state, undefined).text);
    expect(
      [...document.querySelectorAll<HTMLInputElement>('input[name="selected"]:checked')].map(
        (input) => input.value,
      ),
    ).toEqual(['1', '3']);
    expect(getAll).toHaveBeenCalledExactlyOnceWith('selected');
  });

  it('does not scan the accepted selection once for every row', () => {
    const state = withCases(Array.from({ length: 5 }, (_, index) => row(String(index))));
    const includes = vi.spyOn(state.selected, 'includes');
    const document = fragment(renderList(state, undefined).text);
    expect(document.querySelectorAll('input[name="selected"]:checked')).toHaveLength(5);
    expect(includes).not.toHaveBeenCalled();
  });

  it('open the editor of a blank case, which an Add case click made', () => {
    const text = caseList(withCases([row('a'), row('case-3', null)])).text;
    expect(rows(text)[0]?.querySelector<HTMLDetailsElement>('details')?.open).toBe(false);
    expect(rows(text)[1]?.querySelector<HTMLDetailsElement>('details')?.open).toBe(true);
  });

  it('name every control by the case id', () => {
    const [first] = rows(caseList(pageState()).text);
    for (const name of [
      'aria-label="Edit a"',
      'aria-label="a: id"',
      'aria-label="a: input (text)"',
      'aria-label="a: expected (JSON)"',
      'aria-label="a: tags (JSON)"',
      'aria-label="Remove a"',
    ]) {
      expect(first?.querySelector(`[${name}]`)).not.toBeNull();
    }
    expect(first?.querySelector('label')?.textContent).toContain('a');
  });

  it('name a case without an id by its place', () => {
    // The case validator refuses an empty id, so the page has no saved cases to compare it with.
    const [first] = rows(renderList(withCases([row('', 'x'), row('b')]), undefined).text);
    expect(first?.querySelector('[aria-label="Edit case 1"]')).not.toBeNull();
    expect(first?.querySelector('.case-id')?.textContent).toBe('case 1');
  });

  it('clips a long displayed id without changing the editable id value', () => {
    const id = 'x'.repeat(70_000);
    const text = caseList(withCases([row(id, 'input')])).text;
    const label = present(fragment(text).querySelector('.case-id')?.textContent, 'case label');
    expect(Buffer.byteLength(label)).toBeLessThanOrEqual(200);
    expect(label.endsWith('…')).toBe(true);
    expect(fragment(text).querySelector<HTMLInputElement>('[name="case.0.id"]')?.value).toBe(id);
  });

  it('are read-only without cases.save: a view of the row, no field and no Add case button', () => {
    const state = pageState();
    const readOnly = {
      ...state,
      loaded: { ...present(state.loaded, 'loaded'), casesEditable: false },
    };
    const text = page('token', readOnly);
    expect(text).not.toContain('name="case.0.input"');
    expect(text).not.toContain('Add case');
    expect(rows(text)[0]?.querySelector('summary')?.getAttribute('aria-label')).toBe('View a');
    expect(rows(text)[0]?.querySelector('pre')?.textContent).toContain('"id": "a"');
  });

  it('are listed with an Add case button, and Remove stops at the last case', () => {
    expect(page('token', pageState())).toContain('hx-post="/case/add"');
    const [only] = rows(caseList(withCases([row('a')])).text);
    expect(only?.querySelector<HTMLButtonElement>('[aria-label="Remove a"]')?.disabled).toBe(true);
    const [first] = rows(caseList(pageState()).text);
    expect(first?.querySelector<HTMLButtonElement>('[aria-label="Remove a"]')?.disabled).toBe(
      false,
    );
  });

  it('say that the cases of a test file appear after its first run', () => {
    expect(caseList(discoveryState()).text).toContain('The cases appear after the first run.');
    expect(caseList(withCases([])).text).toContain('No cases.');
  });
});

describe('the case fields', () => {
  function textareas(text: string): Map<string, string> {
    return new Map(
      [...fragment(text).querySelectorAll<HTMLTextAreaElement>('textarea')].map((field) => [
        field.name,
        field.value,
      ]),
    );
  }

  it('edit a string as text and any other value as JSON', () => {
    const state = withCases([
      row('a', 'plain text', { expected: 'label' }),
      row('b', { k: [1] }, { expected: 5, tags: ['t'] }),
      row('c', null, { expected: null }),
    ]);
    const fields = textareas(caseList(state).text);
    expect(fields.get('case.0.input')).toBe('plain text');
    expect(fields.get('case.0.expected')).toBe('label');
    expect(fields.get('case.1.input')).toBe('{\n  "k": [\n    1\n  ]\n}');
    expect(fields.get('case.1.expected')).toBe('5');
    expect(fields.get('case.1.tags')).toBe('[\n  "t"\n]');
    expect(fields.get('case.2.input')).toBe('null');
    expect(fields.get('case.2.expected')).toBe('null');
    expect(fields.get('case.0.tags')).toBe('');
    const text = caseList(state).text;
    expect(text).toContain('aria-label="a: input (text)"');
    expect(text).toContain('aria-label="b: input (JSON)"');
    expect(text).toContain('aria-label="c: expected (JSON)"');
  });

  it('keep the characters of a text that JSON would escape, and a leading newline', () => {
    const input = '\nline "one" \\ back\ttab\nline two';
    const text = caseList(withCases([row('a', input)])).text;
    expect(textareas(text).get('case.0.input')).toBe(input);
  });

  it('show what the user typed while the form is not valid', () => {
    const form = new URLSearchParams({
      'case.0.id': 'renamed',
      'case.0.input': 'typed {bad',
      trials: 'x',
    });
    const state = pageState({ form });
    const text = page('token', state);
    expect(textareas(text).get('case.0.input')).toBe('typed {bad');
    const document = fragment(text);
    expect(document.querySelector<HTMLInputElement>('[name="case.0.id"]')?.value).toBe('renamed');
    expect(document.querySelector('[name="trials"]')?.getAttribute('value')).toBe('x');
    expect(rows(text)[0]?.querySelector<HTMLInputElement>('input[name="selected"]')?.checked).toBe(
      false,
    );
  });
});

describe('Your changes', () => {
  it('heads the left column, above the form, with Config and Cases under it', () => {
    const text = page('token', pageState());
    const left = text.slice(text.indexOf('<div class="left">'), text.indexOf('id="results"'));
    const order = [
      '<h2>Your changes</h2>',
      'id="changes-summary"',
      'id="reset"',
      '<form id="editor"',
      '<h3>Config</h3>',
      '<h3>Cases</h3>',
    ].map((part) => left.indexOf(part));
    expect(order.every((position) => position > -1)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  describe('the status line', () => {
    it('says Same as saved when the page holds the saved values', () => {
      expect(summaryLine(editor(pageState()).text)).toBe('Same as saved');
    });

    it('counts the config fields that changed', () => {
      const one = withConfig({ prompt: 'changed', retries: 1 });
      expect(summaryLine(editor(one).text)).toBe('1 config field and 0 cases changed from saved');
      const two = withConfig({ prompt: 'changed', retries: 2 });
      expect(summaryLine(editor(two).text)).toBe('2 config fields and 0 cases changed from saved');
    });

    it('counts the cases that are edited, new or removed, and names none of them', () => {
      const edited = withCases([row('a', 'changed'), row('b', { text: 'second' })]);
      expect(summaryLine(editor(edited).text)).toBe(
        '0 config fields and 1 case changed from saved',
      );
      const added = withCases([row('a', 'first'), row('b', { text: 'second' }), row('c')]);
      expect(summaryLine(editor(added).text)).toBe('0 config fields and 1 case changed from saved');
      const removed = withCases([row('a', 'first')]);
      expect(summaryLine(editor(removed).text)).toBe(
        '0 config fields and 1 case changed from saved',
      );
      const all = withCases([row('a', 'changed'), row('c')]);
      expect(summaryLine(editor(all).text)).toBe('0 config fields and 3 cases changed from saved');
    });

    it('counts a renamed case as one new case and one removed case', () => {
      const renamed = withCases([row('z', 'first'), row('b', { text: 'second' })]);
      expect(summaryLine(editor(renamed).text)).toBe(
        '0 config fields and 2 cases changed from saved',
      );
    });

    it('counts the fields and the cases together', () => {
      const state = withCases([row('a', 'changed'), row('b', { text: 'second' })], {
        config: { prompt: 'changed', retries: 1 },
      });
      expect(summaryLine(editor(state).text)).toBe('1 config field and 1 case changed from saved');
    });

    it('counts a field that only the saved config has, and a field that only the page has', () => {
      const saved = pageState().loaded;
      const loaded = {
        ...present(saved, 'loaded'),
        config: { prompt: 'saved', retries: 1, old: 1 },
      };
      expect(summaryLine(editor({ ...pageState(), loaded }).text)).toBe(
        '1 config field and 0 cases changed from saved',
      );
      expect(summaryLine(editor(withConfig({ prompt: 'saved', retries: 1, extra: 1 })).text)).toBe(
        '1 config field and 0 cases changed from saved',
      );
    });

    it('does not see a case change in rows that the validator reads alike', () => {
      const same = withCases([
        row('a', 'first', { expected: null, metadata: null, skip: null, xfail: null }),
        row('b', { text: 'second' }),
      ]);
      expect(summaryLine(editor(same).text)).toBe('Same as saved');
    });

    it.each([
      ['its tags', { tags: ['x'] }],
      ['its expected value', { expected: 'right' }],
      ['its metadata', { metadata: { note: 'x' } }],
      ['its skip mark', { skip: 'known problem' }],
    ])('sees a case change in %s', (_, extra) => {
      const state = withCases([row('a', 'first', extra), row('b', { text: 'second' })]);
      expect(summaryLine(editor(state).text)).toBe('0 config fields and 1 case changed from saved');
    });

    it('does not count cases that cannot be edited', () => {
      const state = withCases([row('a', 'changed')]);
      const loaded = { ...present(state.loaded, 'loaded'), casesEditable: false };
      const text = editor({ ...state, loaded }).text;
      expect(summaryLine(text)).toBe('Same as saved');
      expect(text).not.toContain('class="badge edited"');
    });

    it('says that the values cannot be compared while the form is not valid', () => {
      const state = withConfig(
        { prompt: 'changed', retries: 1 },
        { form: new URLSearchParams('config.0=changed&trials=x') },
      );
      expect(summaryLine(editor(state).text)).toBe(
        'Fix the error above to see what changed from saved.',
      );
    });
  });

  describe('the note under a config field', () => {
    it('is empty for a field that you did not change', () => {
      const text = editor(withConfig({ prompt: 'changed', retries: 1 })).text;
      expect(note(text, 1)).toBe('');
      expect(note(editor(pageState()).text, 0)).toBe('');
    });

    it('says changed, and shows the saved value, for a field that you changed', () => {
      const text = editor(withConfig({ prompt: 'changed', retries: 5 })).text;
      expect(note(text, 0)).toBe('changed saved: saved');
      expect(note(text, 1)).toBe('changed saved: 1');
    });

    it('shows a saved value of any type on one line', () => {
      const saved = {
        text: 'first line\n  second line',
        flag: true,
        nothing: null,
        list: [1, 'two'],
        blank: '',
        spaces: '   ',
      };
      const current = { text: 'x', flag: false, nothing: 1, list: [], blank: 'x', spaces: 'x' };
      const loaded = { ...present(pageState().loaded, 'loaded'), config: saved };
      const text = editor({ ...pageState({ config: current }), loaded }).text;
      expect(note(text, 0)).toContain('saved: first line second line');
      expect(note(text, 1)).toContain('saved: true');
      expect(note(text, 2)).toContain('saved: null');
      expect(note(text, 3)).toContain('saved: [1,"two"]');
      expect(note(text, 4)).toContain('saved: (empty)');
      expect(note(text, 5)).toContain('saved: (empty)');
    });

    it('says that a field is not in the saved config', () => {
      const text = editor(withConfig({ prompt: 'saved', retries: 1, extra: 'x' })).text;
      expect(note(text, 2)).toBe('changed saved: (not in the saved config)');
    });

    it('clips a long saved value to one short line', () => {
      const loaded = {
        ...present(pageState().loaded, 'loaded'),
        config: { prompt: 'word '.repeat(500), retries: 1 },
      };
      const text = editor({ ...pageState({ config: { prompt: 'x', retries: 1 } }), loaded }).text;
      const shown = present(/saved: ([^<]*)$/.exec(note(text, 0))?.[1], 'saved value');
      expect(Buffer.byteLength(shown)).toBeLessThanOrEqual(80);
      expect(shown.endsWith('…')).toBe(true);
    });

    it('escapes the saved value', () => {
      const loaded = {
        ...present(pageState().loaded, 'loaded'),
        config: { prompt: hostile, retries: 1 },
      };
      const text = editor({ ...pageState({ config: { prompt: 'x', retries: 1 } }), loaded }).text;
      expect(fragment(text).querySelector('script')).toBeNull();
      expect(note(text, 0)).toContain('<script>');
    });

    it('describes its field: the control names the note by its id', () => {
      const text = editor(withConfig({ prompt: 'changed', retries: 1 })).text;
      const document = fragment(text);
      for (const index of [0, 1]) {
        expect(
          document.querySelector(`[name="config.${index}"]`)?.getAttribute('aria-describedby'),
        ).toBe(`config-note-${index}`);
      }
    });

    it('describes a checkbox and a text area as well', () => {
      const config = { on: true, prompt: 'line\nbreak', nested: { a: 1 } };
      const loaded = { ...present(pageState().loaded, 'loaded'), config };
      const text = editor({ ...pageState({ config }), loaded }).text;
      const document = fragment(text);
      expect(document.querySelector<HTMLInputElement>('[name="config.0"]')?.checked).toBe(true);
      for (const index of [0, 1, 2]) {
        expect(
          document.querySelector(`[name="config.${index}"]`)?.getAttribute('aria-describedby'),
        ).toBe(`config-note-${index}`);
      }
    });

    it('shows no change while the form is not valid', () => {
      const state = withConfig(
        { prompt: 'changed', retries: 1 },
        { form: new URLSearchParams('config.0=changed&trials=x') },
      );
      expect(note(editor(state).text, 0)).toBe('');
    });
  });

  describe('the badge of a case row', () => {
    it('says edited for a row that differs from the saved case with its id', () => {
      const text = caseList(withCases([row('a', 'changed'), row('b', { text: 'second' })])).text;
      expect(badge(text, 0)).toEqual({ text: 'edited', classes: 'badge edited' });
      expect(badge(text, 1)).toEqual({ text: '', classes: 'badge' });
    });

    it('says new for a row that no saved case has', () => {
      const text = caseList(
        withCases([row('a', 'first'), row('b', { text: 'second' }), row('c')]),
      ).text;
      expect(badge(text, 2)).toEqual({ text: 'new', classes: 'badge new' });
      expect(badge(text, 0).text).toBe('');
    });

    it('says new for a renamed row, since its id is what identifies a case', () => {
      const text = caseList(withCases([row('z', 'first'), row('b', { text: 'second' })])).text;
      expect(badge(text, 0).text).toBe('new');
    });

    it('is empty for a row that the validator reads like the saved one', () => {
      const alike = row('a', 'first', { expected: null, metadata: null, skip: null, xfail: null });
      const text = caseList(withCases([alike, row('b', { text: 'second' })])).text;
      expect(badge(text, 0).text).toBe('');
    });

    it('describes its row: the checkbox names the badge by its id', () => {
      const [first] = rows(caseList(pageState()).text);
      expect(first?.querySelector('input[name="selected"]')?.getAttribute('aria-describedby')).toBe(
        'case-badge-0',
      );
    });

    it('is not shown for cases that cannot be edited, nor while the form is not valid', () => {
      const state = withCases([row('a', 'changed'), row('b', { text: 'second' })]);
      const loaded = { ...present(state.loaded, 'loaded'), casesEditable: false };
      expect(badge(caseList({ ...state, loaded }).text, 0).text).toBe('');
      const invalid = { ...state, form: new URLSearchParams('trials=x') };
      expect(badge(caseList(invalid).text, 0).text).toBe('');
    });
  });

  describe('Reset to saved', () => {
    it('is on whether or not anything changed, so that a click right after an edit is not lost', () => {
      expect(isDisabled(resetTag(editor(pageState()).text))).toBe(false);
      expect(isDisabled(resetTag(editor(withConfig({ prompt: 'changed', retries: 1 })).text))).toBe(
        false,
      );
      const edited = withCases([row('a', 'changed'), row('b', { text: 'second' })]);
      expect(isDisabled(resetTag(editor(edited).text))).toBe(false);
      const removed = withCases([row('a', 'first')]);
      expect(isDisabled(resetTag(editor(removed).text))).toBe(false);
    });

    it('is off while an action runs, whatever changed', () => {
      for (const busy of ['run', 'pair-saved', 'pair-draft', 'save', 'load'] as const) {
        const state = withConfig({ prompt: 'changed', retries: 1 }, { busy });
        expect(isDisabled(resetTag(editor(state).text))).toBe(true);
      }
    });

    it('is on while the form is not valid: it is the way out', () => {
      const state = pageState({ form: new URLSearchParams('trials=x') });
      expect(isDisabled(resetTag(editor(state).text))).toBe(false);
    });
  });
});
