import { describe, expect, it } from 'vitest';
import { FormIndex } from '../src/form-field.js';
import { save } from '../src/page/save.js';
import { discoveryState, fragment, pageState, present, row } from './page-fixtures.js';

const keys = Array.from({ length: 30 }, (_, index) => `key${String(index).padStart(2, '0')}`);
const long = Object.fromEntries(keys.map((key) => [key, `value of ${key}`]));

function button(text: string): HTMLButtonElement {
  return present(fragment(text).querySelector<HTMLButtonElement>('button'), 'Save button');
}

function stateWith(config: Record<string, unknown>, changed: Record<string, unknown>) {
  const state = pageState({ config: changed, canSave: true });
  return { ...state, loaded: { ...present(state.loaded, 'loaded'), config } };
}

describe('Save', () => {
  it('says No changes, and turns Save off, when the page equals the stored values', () => {
    const text = save(pageState({ canSave: true })).text;
    const document = fragment(text);
    expect(document.textContent).toContain('No changes');
    expect(document.querySelector('.diff')).toBeNull();
    expect(button(text).disabled).toBe(true);
    expect(text).not.toContain('Complete a run');
  });

  it('shows the changed lines of the config with two lines around each change, and no other', () => {
    const changed = { ...long, key15: 'changed' };
    const text = save(stateWith(long, changed)).text;
    const document = fragment(text);
    expect(document.querySelector('h3')?.textContent).toBe('Config');
    expect(document.querySelector('.removed')?.textContent).toContain(
      '-  "key15": "value of key15"',
    );
    expect(document.querySelector('.added')?.textContent).toContain('+  "key15": "changed"');
    for (const near of ['key13', 'key14', 'key16', 'key17']) {
      expect(document.textContent).toContain(`"${near}": "value of ${near}"`);
    }
    for (const far of ['key00', 'key12', 'key18', 'key29']) {
      expect(text).not.toContain(`&quot;${far}&quot;`);
    }
    expect(text.match(/class="gap"/g)).toHaveLength(2);
  });

  it('shows no gap mark at an edge that has no hidden line', () => {
    const text = save(stateWith(long, { ...long, key00: 'changed' })).text;
    expect(text.match(/class="gap"/g)).toHaveLength(1);
    expect(text.indexOf('class="gap"')).toBeGreaterThan(text.indexOf('class="added"'));
    expect(save(stateWith({ a: 1 }, { a: 2 })).text).not.toContain('class="gap"');
  });

  it('joins changes that are near each other in one stretch', () => {
    const text = save(stateWith(long, { ...long, key10: 'x', key13: 'y' })).text;
    expect(text.match(/class="gap"/g)).toHaveLength(2);
    expect(text).toContain('&quot;key11&quot;');
    expect(text).toContain('&quot;key12&quot;');
  });

  it('shows the cases diff only for cases that can be edited, and only the changed rows', () => {
    const state = pageState({ canSave: true });
    state.cases = [row('a', 'first'), row('b', { text: 'second' })];
    Object.assign(present(state.cases[0], 'row'), { input: 'changed' });
    const text = save(state).text;
    const document = fragment(text);
    expect([...document.querySelectorAll('h3')].map((item) => item.textContent)).toEqual(['Cases']);
    expect(document.querySelector('.removed')?.textContent).toContain('-    "input": "first"');
    expect(document.querySelector('.added')?.textContent).toContain('+    "input": "changed"');
    const readOnly = {
      ...state,
      loaded: { ...present(state.loaded, 'loaded'), casesEditable: false },
    };
    expect(save(readOnly).text).toContain('No changes');
  });

  it('turns Save on only for a change that a completed run of your changes covers', () => {
    const changed = stateWith({ a: 1 }, { a: 2 });
    expect(button(save(changed).text).disabled).toBe(false);
    expect(save(changed).text).not.toContain('Complete a run');
    const unrun = { ...changed, canSave: false };
    expect(button(save(unrun).text).disabled).toBe(true);
    expect(save(unrun).text).toContain('Complete a run of your current changes before saving.');
  });

  it.each(['run', 'save', 'load'] as const)('turns Save off while a %s action runs', (busy) => {
    expect(button(save({ ...stateWith({ a: 1 }, { a: 2 }), busy }).text).disabled).toBe(true);
  });

  it('turns Save off, and says why, while the form is not valid', () => {
    const invalid = {
      ...stateWith({ a: 1 }, { a: 1 }),
      canSave: false,
      form: new FormIndex([['config.0', 'x']]),
    };
    const text = save(invalid).text;
    expect(button(text).disabled).toBe(true);
    expect(text).toContain('Complete a run of your current changes before saving.');
  });

  it('handles a test file that has no cases yet', () => {
    expect(save(discoveryState()).text).toContain('No changes');
  });
});
