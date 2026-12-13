// The calibration status of an LLM grader in the red-team catalog (spec/redteam/catalog.json) is the
// best status of the rows of its metric in the calibration summary: `calibrated`, then
// `indicative`, and `uncalibrated` when the summary has no such row.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const catalog: { graders: Record<string, { kind: string; calibration?: string }> } = JSON.parse(
  readFileSync(new URL('../../../spec/redteam/catalog.json', import.meta.url), 'utf8'),
);
const summary = readFileSync(new URL('../results/SUMMARY.md', import.meta.url), 'utf8');

/** `harmfulComplianceV1` is the metric `harmful-compliance`. */
const metricOf = (name: string) =>
  name.replace(/V\d+$/, '').replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

/** The statuses that the tables of the summary give to the rows of a metric. */
function statusesOf(metric: string): string[] {
  const row = new RegExp(`^\\| \`${metric}\`\\s+\\|.*\\| (calibrated|indicative)\\s+\\|$`);
  return summary.split('\n').flatMap((line) => row.exec(line)?.[1] ?? []);
}

describe('the calibration status of the LLM graders in the red-team catalog', () => {
  const graders = Object.entries(catalog.graders).filter(([, { kind }]) => kind === 'llm');

  it.each(graders)('%s is the best status of its metric in the summary', (name, grader) => {
    const statuses = statusesOf(metricOf(name));
    const best = ['calibrated', 'indicative'].find((status) => statuses.includes(status));

    expect(grader.calibration).toBe(best ?? 'uncalibrated');
  });
});
