import type { Html } from '@evalmany/core/internal';
import { shortHashes } from '../format.js';
import type { HistoryRun } from '../read/types.js';
import { html, htmlList } from './html-budget.js';
import { clipped, valueText } from './run-cases.js';
import type { TraceBudget } from './trace.js';

/**
 * The config of a run for its page, behind a click: its hash, and each field with its value. Each
 * text from the config goes through `clipped`, so the markup escapes it and a long prompt does not
 * fill the page. A run that recorded a hash and no config shows the hash alone. A run that recorded
 * neither has nothing to show.
 */
export function configDetails(
  { config, configHash }: Pick<HistoryRun, 'config' | 'configHash'>,
  budget?: TraceBudget,
): Html {
  const hash =
    configHash !== undefined && html`<code title="${configHash}">${shortHashes(configHash)}</code>`;
  if (config === undefined) {
    return hash ? html`<p class="muted">Config not recorded. Hash: ${hash}</p>` : html``;
  }
  const fields = Object.entries(config);
  return html`<details class="config">
<summary>Config ${hash}</summary>
${
  fields.length === 0
    ? html`<p class="muted">The config has no field.</p>`
    : html`<dl class="fields">${htmlList(fields, ([name, value]) => html`<dt><code>${name}</code></dt><dd class="io">${clipped(valueText(value), budget)}</dd>`)}</dl>`
}
</details>`;
}
