// The generated red-team catalogs use the public status of each LLM grader's metric.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { metricStatus, textEvidence } from '../results/status.ts';

const catalog: { graders: Record<string, { kind: string; calibration?: string }> } = JSON.parse(
  readFileSync(new URL('../../../spec/redteam/catalog.json', import.meta.url), 'utf8'),
);
const summary = readFileSync(new URL('../results/SUMMARY.md', import.meta.url), 'utf8');
const evidence = [...textEvidence().values()];

/** `harmfulComplianceV1` is the metric `harmful-compliance`. */
const metricOf = (name: string) =>
  name.replace(/V\d+$/, '').replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

describe('the calibration status of the LLM graders in the red-team catalog', () => {
  const graders = Object.entries(catalog.graders).filter(([, { kind }]) => kind === 'llm');

  it.each(graders)('%s matches the committed results and the summary', (name, grader) => {
    const metric = metricOf(name);
    const sets = evidence.filter(({ recipe }) => recipe === metric);
    const status = metricStatus(sets.map((set) => set.status));
    const row = summary.split('\n').find((line) => line.startsWith(`| \`${metric}\``));
    expect(row?.split('|')[4]?.trim() ?? 'uncalibrated').toBe(status);
    expect(grader.calibration).toBe(status);
  });
});
