// The Save area: what your changes alter in the stored values, and the Save button.

import { type Html, html } from '@trialkit/core/internal';
import { caseRows, type DiffLine, jsonDiff } from '../value-diff.js';
import { flag, oob, RESULTS_SWAP } from './html.js';
import type { PageState } from './state.js';

/** The unchanged lines that stay around a changed line. */
const CONTEXT_LINES = 2;

const MARKERS = { added: '+', removed: '-', same: ' ' };

/** The changed lines and their context, with `null` for each run of lines that the page leaves out. */
function changedLines(lines: readonly DiffLine[]): (DiffLine | null)[] {
  const changed = lines.map(({ kind }) => kind !== 'same');
  const shown: (DiffLine | null)[] = [];
  for (const [index, line] of lines.entries()) {
    const near = changed.slice(Math.max(0, index - CONTEXT_LINES), index + CONTEXT_LINES + 1);
    if (near.includes(true)) shown.push(line);
    else if (shown.at(-1) !== null) shown.push(null);
  }
  return shown;
}

function diffBlock(title: string, lines: readonly DiffLine[]): Html | undefined {
  if (lines.every(({ kind }) => kind === 'same')) return undefined;
  const rows = changedLines(lines).map((line) =>
    line === null
      ? html`<span class="gap">…\n</span>`
      : html`<span class="${line.kind}">${MARKERS[line.kind]}${line.text}\n</span>`,
  );
  return html`<h3>${title}</h3><pre class="diff">${rows}</pre>`;
}

/** The Save section. Save needs a change and a completed run of your current changes. */
export function save(state: PageState, outOfBand = false): Html {
  const { loaded } = state;
  if (!loaded) return html`<section id="save"${oob(outOfBand)}></section>`;
  const config = jsonDiff(loaded.config, state.config);
  const cases = loaded.casesEditable ? jsonDiff(caseRows(loaded.cases), caseRows(state.cases)) : [];
  const changed = [...config, ...cases].some(({ kind }) => kind !== 'same');
  const blocked = state.busy !== undefined || state.form !== undefined;
  return html`<section id="save"${oob(outOfBand)}><h2>Save candidate</h2>
    ${changed ? [diffBlock('Config', config), diffBlock('Cases', cases)] : html`<p>No changes</p>`}
    <button type="button" hx-post="/save" hx-include="#editor" hx-sync="#editor:queue last"${RESULTS_SWAP}${flag('disabled', !(changed && state.canSave) || blocked)}>Save</button>
    ${(changed || state.form !== undefined) && !state.canSave && html`<p>Complete a run of your current changes before saving.</p>`}
    ${state.unrunCases && state.unrunCases.length > 0 && html`<p>Run changed cases before saving: ${state.unrunCases.join(', ')}</p>`}
  </section>`;
}
