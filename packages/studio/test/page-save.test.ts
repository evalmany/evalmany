import { describe, expect, it } from 'vitest';
import { save } from '../src/page/save.js';
import { discoveryState, pageState, present, row } from './page-fixtures.js';

const keys = Array.from({ length: 30 }, (_, index) => `key${String(index).padStart(2, '0')}`);
const long = Object.fromEntries(keys.map((key) => [key, `value of ${key}`]));

function button(text: string): string {
  return present(/<button[^>]*>Save<\/button>/.exec(text)?.[0], 'Save button');
}

function stateWith(config: Record<string, unknown>, changed: Record<string, unknown>) {
  const state = pageState({ config: changed, canSave: true });
  return { ...state, loaded: { ...present(state.loaded, 'loaded'), config } };
}

describe('Save', () => {
  it('says No changes, and turns Save off, when the page equals the stored values', () => {
    const text = save(pageState({ canSave: true })).text;
    expect(text).toContain('<p>No changes</p>');
    expect(text).not.toContain('class="diff"');
    expect(button(text)).toMatch(/ disabled>/);
    expect(text).not.toContain('Complete a run');
  });

  it('shows the changed lines of the config with two lines around each change, and no other', () => {
    const changed = { ...long, key15: 'changed' };
    const text = save(stateWith(long, changed)).text;
    expect(text).toContain('<h3>Config</h3>');
    expect(text).toContain(
      '<span class="removed">-  &quot;key15&quot;: &quot;value of key15&quot;,\n</span>',
    );
    expect(text).toContain(
      '<span class="added">+  &quot;key15&quot;: &quot;changed&quot;,\n</span>',
    );
    for (const near of ['key13', 'key14', 'key16', 'key17']) {
      expect(text).toContain(
        `<span class="same">   &quot;${near}&quot;: &quot;value of ${near}&quot;,\n</span>`,
      );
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
    expect(text).toContain('<h3>Cases</h3>');
    expect(text).not.toContain('<h3>Config</h3>');
    expect(text).toContain(
      '<span class="removed">-    &quot;input&quot;: &quot;first&quot;\n</span>',
    );
    expect(text).toContain(
      '<span class="added">+    &quot;input&quot;: &quot;changed&quot;\n</span>',
    );
    const readOnly = {
      ...state,
      loaded: { ...present(state.loaded, 'loaded'), casesEditable: false },
    };
    expect(save(readOnly).text).toContain('<p>No changes</p>');
  });

  it('turns Save on only for a change that a completed run of your changes covers', () => {
    const changed = stateWith({ a: 1 }, { a: 2 });
    expect(button(save(changed).text)).not.toMatch(/ disabled>/);
    expect(save(changed).text).not.toContain('Complete a run');
    const unrun = { ...changed, canSave: false };
    expect(button(save(unrun).text)).toMatch(/ disabled>/);
    expect(save(unrun).text).toContain(
      '<p>Complete a run of your current changes before saving.</p>',
    );
  });

  it.each(['run', 'save', 'load'] as const)('turns Save off while a %s action runs', (busy) => {
    expect(button(save({ ...stateWith({ a: 1 }, { a: 2 }), busy }).text)).toMatch(/ disabled>/);
  });

  it('turns Save off, and says why, while the form is not valid', () => {
    const invalid = {
      ...stateWith({ a: 1 }, { a: 1 }),
      canSave: false,
      form: new URLSearchParams('config.0=x'),
    };
    const text = save(invalid).text;
    expect(button(text)).toMatch(/ disabled>/);
    expect(text).toContain('Complete a run of your current changes before saving.');
  });

  it('handles a test file that has no cases yet', () => {
    expect(save(discoveryState()).text).toContain('<p>No changes</p>');
  });

  it('asks the server to save the form, and swaps Results and the Reset button only', () => {
    expect(button(save(stateWith({ a: 1 }, { a: 2 })).text)).toContain(
      'hx-post="/save" hx-include="#editor" hx-sync="#editor:queue last" hx-target="#results" hx-select="#results" hx-swap="outerHTML" hx-select-oob="#reset,#form-version"',
    );
  });

  it('is a fragment that swaps itself out of band when asked, and empty before the studio loads', () => {
    expect(save(pageState(), true).text).toMatch(/^<section id="save" hx-swap-oob="outerHTML">/);
    expect(save(pageState({ loaded: undefined }), true).text).toBe(
      '<section id="save" hx-swap-oob="outerHTML"></section>',
    );
  });
});
