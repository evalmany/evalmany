import { describe, expect, it } from 'vitest';
import { pageChanges } from '../src/page/changes-view.js';
import { caseLabels, editor as renderEditor, caseList as renderList } from '../src/page/editor.js';
import {
  draftUpdates,
  gridUpdates,
  type PageState,
  page,
  workspaceUpdates,
} from '../src/page/page.js';
import { discoveryState, hostile, pageState, present, row } from './page-fixtures.js';

/** The case rows and the editor of a page state, with what changed from the saved values. */
function caseList(state: PageState) {
  return renderList(state, pageChanges(state));
}

function editor(state: PageState) {
  return renderEditor(state, pageChanges(state));
}

/** The `<li>` of the case rows, in order. */
function rows(text: string): string[] {
  return [...text.matchAll(/<li class="case">[\s\S]*?<\/li>/g)].map(([item]) => item);
}

function withCases(cases: PageState['cases'], overrides: Partial<PageState> = {}): PageState {
  return pageState({ cases, selected: cases.map((_, index) => index), ...overrides });
}

/** What the note under the config field `index` says. */
function note(text: string, index: number): string {
  const pattern = new RegExp(`<p class="saved" id="config-note-${index}"[^>]*>([\\s\\S]*?)</p>`);
  return present(pattern.exec(text)?.[1], `note ${index}`);
}

/** The badge of the case row `index`: its text, and its classes. */
function badge(text: string, index: number): { text: string; classes: string } {
  const pattern = new RegExp(
    `<span class="(badge[^"]*)" id="case-badge-${index}"[^>]*>([^<]*)</span>`,
  );
  const [, classes, shown] = present(pattern.exec(text), `badge ${index}`);
  return { text: present(shown, 'text'), classes: present(classes, 'classes') };
}

function summaryLine(text: string): string {
  return present(/<p id="changes-summary"[^>]*>([^<]*)<\/p>/.exec(text)?.[1], 'summary line');
}

function isDisabled(tag: string): boolean {
  return /\sdisabled(?=[\s>])/.test(tag);
}

function resetTag(text: string): string {
  return present(/<button[^>]*id="reset"[^>]*>Reset to saved<\/button>/.exec(text)?.[0], 'Reset');
}

/** The page state with the saved config as it is, and a config value changed. */
function withConfig(config: Record<string, unknown>, overrides: Partial<PageState> = {}) {
  return pageState({ config, ...overrides });
}

describe('the case rows', () => {
  it('show a checkbox, the id and a short input, with the editor closed', () => {
    const [first, second] = rows(caseList(pageState()).text);
    expect(first).toContain(
      '<input type="checkbox" name="selected" value="0" aria-describedby="case-badge-0" checked>',
    );
    expect(first).toContain('<span class="case-id" id="case-id-0">a</span>');
    expect(first).toContain('<span class="excerpt" id="case-excerpt-0">first</span>');
    expect(second).toContain(
      '<span class="excerpt" id="case-excerpt-1">{&quot;text&quot;:&quot;second&quot;}</span>',
    );
    for (const item of [first, second]) {
      expect(item).toMatch(/<details><summary/);
      expect(item).not.toContain('<details open');
    }
  });

  it('check only the selected cases', () => {
    const text = caseList(pageState({ selected: [1] })).text;
    expect(rows(text)[0]).not.toContain(' checked');
    expect(rows(text)[1]).toContain(' checked');
  });

  it('open the editor of a blank case, which an Add case click made', () => {
    const text = caseList(withCases([row('a'), row('case-3', null)])).text;
    expect(rows(text)[0]).not.toContain('<details open');
    expect(rows(text)[1]).toContain('<details open>');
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
      expect(first).toContain(name);
    }
    expect(first).toMatch(
      /<label class="pick"><input[^>]*> <span class="case-id" id="case-id-0">a<\/span><\/label>/,
    );
  });

  it('name a case without an id by its place', () => {
    // The case validator refuses an empty id, so the page has no saved cases to compare it with.
    const [first] = rows(renderList(withCases([row('', 'x'), row('b')]), undefined).text);
    expect(first).toContain('aria-label="Edit case 1"');
    expect(first).toContain('<span class="case-id" id="case-id-0">case 1</span>');
  });

  it('clips a long displayed id without changing the editable id value', () => {
    const id = 'x'.repeat(70_000);
    const text = caseList(withCases([row(id, 'input')])).text;
    const label = present(/id="case-id-0">([^<]*)<\/span>/.exec(text)?.[1], 'case label');
    expect(Buffer.byteLength(label)).toBeLessThanOrEqual(200);
    expect(label.endsWith('…')).toBe(true);
    expect(text.includes(`name="case.0.id" value="${id}"`)).toBe(true);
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
    expect(rows(text)[0]).toContain('<summary aria-label="View a">View</summary><pre>');
    expect(rows(text)[0]).toContain('&quot;id&quot;: &quot;a&quot;');
  });

  it('are listed with an Add case button, and Remove stops at the last case', () => {
    expect(page('token', pageState())).toContain('hx-post="/case/add"');
    const [only] = rows(caseList(withCases([row('a')])).text);
    expect(only).toMatch(/<button[^>]*aria-label="Remove a"[^>]*disabled/);
    const [first] = rows(caseList(pageState()).text);
    expect(first).not.toMatch(/<button[^>]*aria-label="Remove a"[^>]*disabled/);
  });

  it('say that the cases of a test file appear after its first run', () => {
    expect(caseList(discoveryState()).text).toContain('The cases appear after the first run.');
    expect(caseList(withCases([])).text).toContain('No cases.');
  });
});

describe('the case fields', () => {
  function textareas(text: string): Map<string, string> {
    return new Map(
      [...text.matchAll(/<textarea name="(case\.\d+\.\w+)"[^>]*>\n([\s\S]*?)<\/textarea>/g)].map(
        ([, name, body]) => [present(name, 'name'), present(body, 'body')],
      ),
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
    expect(fields.get('case.1.input')).toBe('{\n  &quot;k&quot;: [\n    1\n  ]\n}');
    expect(fields.get('case.1.expected')).toBe('5');
    expect(fields.get('case.1.tags')).toBe('[\n  &quot;t&quot;\n]');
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
    // The browser drops the first newline after the tag, so the page adds one before the value:
    // the source has two newlines, and the textarea shows the one of the value.
    expect(text).toContain(
      `rows="3" aria-label="a: input (text)">\n${input.replaceAll('"', '&quot;')}</textarea>`,
    );
    expect(textareas(text).get('case.0.input')).toBe(input.replaceAll('"', '&quot;'));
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
    expect(text).toContain('name="case.0.id" value="renamed"');
    expect(text).toContain('name="trials" min="1" step="1" value="x"');
    expect(rows(text)[0]).not.toContain(' checked');
  });

  it('post the whole form to /draft on a change and on Enter, and never replace the editor', () => {
    const text = editor(pageState()).text;
    expect(text).toMatch(
      /<form id="editor" hx-post="\/draft" hx-trigger="change, submit"[^>]*hx-swap="none"/,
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

    it('is a fragment of its own, out of band, when asked', () => {
      const text = draftUpdates(pageState(), true);
      expect(text).toContain('<p id="changes-summary" hx-swap-oob="outerHTML">Same as saved</p>');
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
      expect(note(text, 0)).toBe('<span class="mark">changed</span> saved: saved');
      expect(note(text, 1)).toBe('<span class="mark">changed</span> saved: 1');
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
      expect(note(text, 3)).toContain('saved: [1,&quot;two&quot;]');
      expect(note(text, 4)).toContain('saved: (empty)');
      expect(note(text, 5)).toContain('saved: (empty)');
    });

    it('says that a field is not in the saved config', () => {
      const text = editor(withConfig({ prompt: 'saved', retries: 1, extra: 'x' })).text;
      expect(note(text, 2)).toBe(
        '<span class="mark">changed</span> saved: (not in the saved config)',
      );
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
      expect(note(text, 0)).not.toContain('<script>');
      expect(note(text, 0)).toContain('&lt;script&gt;');
    });

    it('describes its field: the control names the note by its id', () => {
      const text = editor(withConfig({ prompt: 'changed', retries: 1 })).text;
      expect(text).toContain(
        '<label>prompt<input type="text" name="config.0" value="changed" aria-describedby="config-note-0"></label>',
      );
      expect(text).toContain(
        'name="config.1" value="1" step="any" aria-describedby="config-note-1"',
      );
    });

    it('describes a checkbox and a text area as well', () => {
      const config = { on: true, prompt: 'line\nbreak', nested: { a: 1 } };
      const loaded = { ...present(pageState().loaded, 'loaded'), config };
      const text = editor({ ...pageState({ config }), loaded }).text;
      expect(text).toContain(
        '<input type="checkbox" name="config.0" aria-describedby="config-note-0" checked>',
      );
      expect(text).toContain(
        '<textarea name="config.1" rows="4" aria-describedby="config-note-1">',
      );
      expect(text).toContain(
        '<textarea name="config.2" rows="4" aria-describedby="config-note-2">',
      );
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
      expect(first).toContain('aria-describedby="case-badge-0"');
      expect(first).toMatch(
        /<\/label> <span class="badge" id="case-badge-0"><\/span> <span class="excerpt"/,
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

    it('posts the form to /reset, replaces the workspace, and queues behind a change in the form', () => {
      const tag = resetTag(editor(pageState()).text);
      expect(tag).toContain('hx-post="/reset"');
      expect(tag).toContain('hx-include="#editor"');
      expect(tag).toContain('hx-target="#workspace" hx-swap="outerHTML"');
      expect(tag).toContain('hx-sync="#editor:queue last"');
    });

    it('is a button of its own, out of band, when asked', () => {
      const state = withConfig({ prompt: 'changed', retries: 1 });
      const tag = resetTag(gridUpdates(state));
      expect(tag).toContain('hx-swap-oob="outerHTML"');
      expect(resetTag(editor(state).text)).not.toContain('hx-swap-oob');
    });
  });
});

describe('the rows after a change in the form', () => {
  it('update the id and the input excerpt in place, out of band', () => {
    const state = pageState();
    Object.assign(present(state.cases[0], 'row'), { id: 'renamed', input: 'changed input' });
    const spans = caseLabels(state).map(({ text }) => text);
    expect(spans).toHaveLength(4);
    expect(spans[0]).toBe(
      '<span class="case-id" id="case-id-0" hx-swap-oob="outerHTML">renamed</span>',
    );
    expect(spans[1]).toBe(
      '<span class="excerpt" id="case-excerpt-0" hx-swap-oob="outerHTML">changed input</span>',
    );
    expect(draftUpdates(state, true)).toContain(spans.join(''));
  });

  it('update the badges, the notes and the status line in place, out of band', () => {
    const state = pageState({ config: { prompt: 'changed', retries: 1 } });
    Object.assign(present(state.cases[1], 'row'), { input: 'changed input' });
    const text = draftUpdates(state, true);
    expect(text).toContain(
      '<span class="badge edited" id="case-badge-1" hx-swap-oob="outerHTML">edited</span>',
    );
    expect(text).toContain('<span class="badge" id="case-badge-0" hx-swap-oob="outerHTML"></span>');
    expect(text).toContain(
      '<p class="saved" id="config-note-0" hx-swap-oob="outerHTML"><span class="mark">changed</span> saved: saved</p>',
    );
    expect(text).toContain('<p class="saved" id="config-note-1" hx-swap-oob="outerHTML"></p>');
    expect(text).toContain(
      '<p id="changes-summary" hx-swap-oob="outerHTML">1 config field and 1 case changed from saved</p>',
    );
  });

  it('clear the badges and the notes when the form is not valid', () => {
    const state = pageState({
      config: { prompt: 'changed', retries: 1 },
      form: new URLSearchParams('trials=x'),
    });
    const text = draftUpdates(state, true);
    expect(text).toContain('<p class="saved" id="config-note-0" hx-swap-oob="outerHTML"></p>');
    expect(text).toContain('Fix the error above to see what changed from saved.');
  });

  it('are not sent when the cases cannot be edited', () => {
    const state = pageState();
    const readOnly = {
      ...state,
      loaded: { ...present(state.loaded, 'loaded'), casesEditable: false },
    };
    const text = draftUpdates(readOnly, true);
    expect(text).not.toContain('case-id-0');
    expect(text).not.toContain('case-badge-0');
  });

  it('are listed again when a run that listed its own cases ends, and at no other time', () => {
    const listed = discoveryState();
    const found = { ...listed, cases: [row('x'), row('y')], selected: [0, 1] };
    const last = gridUpdates(found);
    expect(last).toContain('<ul id="case-list" class="cases" hx-swap-oob="outerHTML">');
    expect(last).toContain('case-id-1');
    expect(gridUpdates({ ...found, busy: 'run' })).not.toContain('case-list');
    expect(gridUpdates(pageState())).not.toContain('case-list');
    expect(draftUpdates(found, true)).not.toContain('case-list');
  });
});

describe('what changed after an action', () => {
  it('is sent again when the last poll of an action ends, because a save or a load changes the saved values', () => {
    const state = pageState({ config: { prompt: 'changed', retries: 1 } });
    const loaded = {
      ...present(state.loaded, 'loaded'),
      config: { prompt: 'changed', retries: 1 },
    };
    const text = gridUpdates({ ...state, loaded });
    expect(text).toContain('<p id="changes-summary" hx-swap-oob="outerHTML">Same as saved</p>');
    expect(text).toContain('<p class="saved" id="config-note-0" hx-swap-oob="outerHTML"></p>');
    // The Run buttons turned Reset off when the action started; the last poll turns it on.
    expect(isDisabled(resetTag(text))).toBe(false);
  });

  it('has Reset off in the answer to an action that starts, where a Run button takes it from', () => {
    const text = workspaceUpdates(pageState({ busy: 'run' }));
    expect(isDisabled(resetTag(text))).toBe(true);
    expect(isDisabled(resetTag(workspaceUpdates(pageState())))).toBe(false);
  });

  it('is not sent while the action runs', () => {
    for (const busy of ['run', 'pair-saved', 'pair-draft', 'save', 'load'] as const) {
      const text = gridUpdates(pageState({ busy }));
      expect(text).not.toContain('changes-summary');
      expect(text).not.toContain('id="reset"');
    }
  });

  it('is in the page and in the answer to an action that replaces the workspace', () => {
    const state = pageState({ config: { prompt: 'changed', retries: 1 } });
    for (const text of [page('token', state), workspaceUpdates(state)]) {
      expect(text).toContain('<h2>Your changes</h2>');
      expect(text).toContain(
        '<p id="changes-summary">1 config field and 0 cases changed from saved</p>',
      );
    }
  });

  it('is not sent before the studio loads', () => {
    const state = pageState({ loaded: undefined });
    expect(gridUpdates(state)).not.toContain('changes-summary');
    expect(gridUpdates(state)).not.toContain('id="reset"');
  });
});
