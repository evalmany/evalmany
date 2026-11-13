import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runEval } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { canonicalJson, sha256Hex } from '@trialkit/core/util';
import { expect, it } from 'vitest';
import { compareRuns, readHistory } from '../src/index.js';

/**
 * A run of one case whose judge records `settings` as `@trialkit/judge` does: the hash of their
 * canonical JSON in `data.judge.settingsHash`. A judge of an earlier version recorded none.
 */
async function judgedRun(dir: string, name: string, settings?: Record<string, unknown>) {
  const runDir = join(dir, name);
  const judge = {
    model: 'fake:judge',
    template: 'classifier@1',
    promptHash: 'same-prompt',
    ...(settings && { settingsHash: `sha256:${await sha256Hex(canonicalJson(settings))}` }),
  };
  await runEval(
    {
      name: 'judged',
      dataset: { cases: [{ id: 'c', input: 'q' }] },
      task: () => 'a',
      scorers: [
        {
          name: 'judge',
          version: 'classifier@1',
          score: () => ({ value: 1, pass: true, data: { judge } }),
        },
      ],
    },
    { reporters: [jsonlFile({ dir: runDir })] },
  );
  return (await readHistory([runDir])).runs;
}

it('compares settings hashes from recorded judge scores, not only prompt hashes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'trialkit-judge-settings-'));
  const evidence = 'canonical-json';
  const settings = [
    { temperature: null, evidence, choices: { ok: 0.4 }, passByLabel: { ok: false } },
    { temperature: null, evidence, choices: { ok: 0.6 }, passByLabel: { ok: true } },
    { temperature: null, evidence, choices: { ok: 0.4 }, passByLabel: { ok: true } },
    { temperature: 0, evidence, choices: { ok: 0.4 }, passByLabel: { ok: false } },
    {
      temperature: null,
      evidence: 'insertion-order',
      choices: { ok: 0.4 },
      passByLabel: { ok: false },
    },
    { temperature: null, evidence, choices: { ok: 0.4 }, passByLabel: { ok: false } },
  ];
  try {
    const histories = [];
    for (const [index, value] of settings.entries()) {
      histories.push(await judgedRun(dir, String(index), value));
    }
    const [baseline, ...others] = histories;
    if (baseline === undefined) throw new Error('missing baseline history');
    const unchanged = others.pop();
    if (unchanged === undefined) throw new Error('missing unchanged history');
    expect(others).toHaveLength(4);
    for (const head of others) {
      const result = compareRuns(baseline, head);
      expect(result.evals[0]?.differences).toEqual([
        expect.objectContaining({ kind: 'judge', name: 'judge settings hash' }),
      ]);
    }
    expect(compareRuns(baseline, unchanged).evals[0]?.differences).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('reports a run without a settings hash as different from a run that has one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'trialkit-judge-settings-'));
  try {
    const earlier = await judgedRun(dir, 'earlier');
    const later = await judgedRun(dir, 'later', { temperature: null, evidence: 'canonical-json' });
    const [difference] = compareRuns(earlier, later).evals[0]?.differences ?? [];
    expect(difference).toMatchObject({ kind: 'judge', name: 'judge settings hash', base: '-' });
    expect(difference?.head).toMatch(/^sha256:[0-9a-f]{64}$/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
