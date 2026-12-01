// The editor: what you changed from the saved values, and the form with the config fields, the
// trial count and the case rows. Every field is named for the server (`config.N`, `case.N.part`,
// `selected`, `trials`) and posts when it changes.

import { type Html, html } from '@trialkit/core/internal';
import {
  caseExpectsJson,
  configExpectsJson,
  fieldText,
  fieldUsesJson,
  preserveFormText,
} from '../form-field.js';
import type { JsonObject } from '../protocol.js';
import { type CaseMark, changeSummary, type SavedChanges } from './changes-view.js';
import { clip, excerpt, flag, oob } from './html.js';
import { discovering, type PageState, rowId } from './state.js';

function editableField(
  form: URLSearchParams | undefined,
  name: string,
  previous: unknown,
  expectsJson: boolean,
): { text: string; json: boolean } {
  const submitted = form?.get(name);
  if (expectsJson && submitted != null) return { text: submitted, json: true };
  const value = submitted ?? previous;
  const json = fieldUsesJson(value, expectsJson);
  // When a mounted text control posted NUL, escape that submission, not the last accepted value.
  const exact =
    json && submitted != null && typeof previous === 'string'
      ? preserveFormText(previous, submitted)
      : value;
  return { text: fieldText(exact, json), json };
}

function jsonMarker(name: string): Html {
  return html`<input type="hidden" name="${name}.json" value="1">`;
}

/** The saved value of a config field, on one line. */
function savedValue(state: PageState, key: string): string {
  const saved = state.loaded?.config ?? {};
  if (!Object.hasOwn(saved, key)) return '(not in the saved config)';
  return excerpt(saved[key]) || '(empty)';
}

/** The note under a config field: empty, or `changed` and the saved value. A field describes itself by it. */
function savedNote(
  state: PageState,
  key: string,
  index: number,
  changes: SavedChanges | undefined,
  outOfBand: boolean,
): Html {
  const changed = changes?.fields.has(key) === true;
  return html`<p class="saved" id="config-note-${index}"${oob(outOfBand)}>${
    changed && html`<span class="mark">changed</span> saved: ${savedValue(state, key)}`
  }</p>`;
}

function configControl(state: PageState, key: string, value: unknown, index: number): Html {
  const name = `config.${index}`;
  const note = html` aria-describedby="config-note-${index}"`;
  const form = state.form;
  const markedJson = form?.has(`${name}.json`) === true;
  if (typeof value === 'boolean' && !markedJson) {
    const selected = form ? form.has(name) : value;
    return html`<label><input type="checkbox" name="${name}"${note}${flag('checked', selected)}> ${key}</label>`;
  }
  if (typeof value === 'number' && !markedJson) {
    return html`<label>${key}<input type="number" name="${name}" value="${form?.get(name) ?? String(value)}" step="any"${note}></label>`;
  }
  const { text, json } = editableField(form, name, value, markedJson || configExpectsJson(value));
  if (json || /[\r\n]/.test(text)) {
    // HTML discards one leading newline in a textarea; add one before the actual value.
    return html`${json && jsonMarker(name)}<label>${key}<textarea name="${name}" rows="4"${note}>
${text}</textarea></label>`;
  }
  return html`<label>${key}<input type="text" name="${name}" value="${text}"${note}></label>`;
}

function configFields(state: PageState, changes: SavedChanges | undefined): Html[] {
  return Object.entries(state.config).map(
    ([key, value], index) =>
      html`${configControl(state, key, value, index)}${savedNote(state, key, index, changes, false)}`,
  );
}

/** Edit a case value as text or marked JSON, matching the posted control format. */
function valueField(
  state: PageState,
  row: JsonObject,
  index: number,
  part: string,
  label: string,
): Html {
  const name = `case.${index}.${part}`;
  const value = row[part];
  const { text, json } = editableField(
    state.form,
    name,
    value,
    state.form?.has(`${name}.json`) === true || caseExpectsJson(part, value),
  );
  const kind = json ? 'JSON' : 'text';
  // HTML discards one leading newline in a textarea; add one before the actual value.
  return html`${json && jsonMarker(name)}<label>${part} (${kind})<textarea name="${name}" rows="3" aria-label="${label}: ${part} (${kind})">
${text}</textarea></label>`;
}

function caseEditor(state: PageState, row: JsonObject, index: number, label: string): Html {
  const idName = `case.${index}.id`;
  const id = editableField(
    state.form,
    idName,
    rowId(row),
    state.form?.has(`${idName}.json`) === true,
  );
  const { input, expected } = row;
  const blank = input === null && expected === undefined;
  return html`<details${flag('open', blank)}><summary aria-label="Edit ${label}">Edit</summary>
    ${id.json && jsonMarker(idName)}<label>id${id.json ? ' (JSON)' : ''}<textarea name="${idName}" rows="1" aria-label="${label}: id">
${id.text}</textarea></label>
    ${['input', 'expected', 'tags'].map((part) => valueField(state, row, index, part, label))}
    <button type="button" name="remove" value="${index}" aria-label="Remove ${label}" hx-post="/case/remove" hx-include="#editor" hx-target="#workspace" hx-swap="outerHTML" hx-sync="#editor:queue last"${flag('disabled', state.cases.length <= 1)}>Remove</button>
  </details>`;
}

function caseLabel(row: JsonObject, index: number): string {
  const id = rowId(row);
  return id === '' ? `case ${index + 1}` : clip(id, 200);
}

function idSpan(row: JsonObject, index: number, outOfBand: boolean): Html {
  return html`<span class="case-id" id="case-id-${index}"${oob(outOfBand)}>${caseLabel(row, index)}</span>`;
}

function excerptSpan(row: JsonObject, index: number, outOfBand: boolean): Html {
  const { input } = row;
  return html`<span class="excerpt" id="case-excerpt-${index}"${oob(outOfBand)}>${excerpt(input)}</span>`;
}

/** The badge of a row: empty, or `new` or `edited`. A row describes itself by it. */
function caseBadge(mark: CaseMark | undefined, index: number, outOfBand: boolean): Html {
  return html`<span class="badge${mark && ` ${mark}`}" id="case-badge-${index}"${oob(outOfBand)}>${mark}</span>`;
}

/**
 * The id and the input excerpt of every row, out of band. A change in the form sends them, so that
 * the rows show an edit; the editors, with their open `<details>`, stay in place.
 */
export function caseLabels(state: PageState): Html[] {
  return state.cases.flatMap((row, index) => [
    idSpan(row, index, true),
    excerptSpan(row, index, true),
  ]);
}

function caseRow(
  state: PageState,
  row: JsonObject,
  index: number,
  changes: SavedChanges | undefined,
  selected: boolean,
): Html {
  const label = caseLabel(row, index);
  const details =
    state.loaded?.casesEditable === true
      ? caseEditor(state, row, index, label)
      : html`<details><summary aria-label="View ${label}">View</summary><pre>${fieldText(row, true)}</pre></details>`;
  return html`<li class="case">
    <div class="case-row"><label class="pick"><input type="checkbox" name="selected" value="${index}" aria-describedby="case-badge-${index}"${flag('checked', selected)}> ${idSpan(row, index, false)}</label> ${caseBadge(changes?.marks[index], index, false)} ${excerptSpan(row, index, false)}</div>
    ${details}
  </li>`;
}

/**
 * The case rows. A run of a test file that lists its own cases sends them again out of band
 * when it ends; no other response replaces them.
 */
export function caseList(
  state: PageState,
  changes: SavedChanges | undefined,
  outOfBand = false,
): Html {
  const none = html`<li class="muted">${discovering(state) ? 'The cases appear after the first run.' : 'No cases.'}</li>`;
  const selected = new Set<string | number>(
    state.form ? state.form.getAll('selected') : state.selected,
  );
  return html`<ul id="case-list" class="cases"${oob(outOfBand)}>${
    state.cases.length > 0
      ? state.cases.map((row, index) =>
          caseRow(state, row, index, changes, selected.has(state.form ? String(index) : index)),
        )
      : none
  }</ul>`;
}

function changeLine(changes: SavedChanges | undefined, outOfBand: boolean): Html {
  const text = changes
    ? changeSummary(changes)
    : 'Fix the error above to see what changed from saved.';
  return html`<p id="changes-summary"${oob(outOfBand)}>${text}</p>`;
}

/**
 * Reset to saved. It posts the form too, so that the server keeps the selection. It works when the
 * page holds the saved values as well: a click right after an edit would be lost if the edit had
 * to turn the button on first. An action that runs turns it off: the answer to a Run button swaps
 * it (`RESULTS_SWAP`).
 */
export function resetButton(state: PageState, outOfBand = false): Html {
  return html`<button type="button" id="reset" hx-post="/reset" hx-include="#editor" hx-target="#workspace" hx-swap="outerHTML" hx-sync="#editor:replace"${oob(outOfBand)}${flag('disabled', state.busy !== undefined)}>Reset to saved</button>`;
}

/**
 * The parts of the left column that show what you changed, out of band: the summary, the note under
 * each config field and the badge of each row. The form stays in place.
 */
export function changeParts(state: PageState, changes: SavedChanges | undefined): Html[] {
  if (!state.loaded) return [];
  const notes = Object.keys(state.config).map((key, index) =>
    savedNote(state, key, index, changes, true),
  );
  const badges = state.loaded.casesEditable
    ? state.cases.map((_, index) => caseBadge(changes?.marks[index], index, true))
    : [];
  return [changeLine(changes, true), ...notes, ...badges];
}

/** The revision travels with each positional form submission. */
export function formVersion(state: PageState, outOfBand = false): Html {
  return html`<input type="hidden" id="form-version" name="version" value="${state.version}"${oob(outOfBand)}>`;
}

/** The left column. A change in a field, or Enter in a field, posts the whole form to `/draft`. */
export function editor(state: PageState, changes: SavedChanges | undefined): Html {
  return html`<section class="changes"><h2>Your changes</h2>${changeLine(changes, false)}${resetButton(state)}</section>
  <form id="editor" hx-post="/draft" hx-trigger="change, submit" hx-target="#workspace" hx-swap="none" hx-sync="this:queue last">
    ${formVersion(state)}
    <section><h3>Config</h3><p class="muted">Config is recorded in each run. Do not put secrets here.</p>${configFields(state, changes)}</section>
    <section><h3>Cases</h3>
      <label class="trials">Trials per case<input type="number" name="trials" min="1" step="1" value="${state.form?.get('trials') ?? String(state.trials)}"></label>
      ${caseList(state, changes)}
      ${state.loaded?.casesEditable === true && html`<button type="button" hx-post="/case/add" hx-include="#editor" hx-target="#workspace" hx-swap="outerHTML" hx-sync="#editor:queue last">Add case</button>`}
    </section>
  </form>`;
}
