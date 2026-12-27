import { join } from 'node:path';
import { runEval } from '@evalmany/core';
import { jsonlFile } from '@evalmany/core/node';
import { canonicalJson, sha256Hex } from '@evalmany/core/util';
import { describe, expect, it } from 'vitest';
import {
  compareRuns,
  type HistoryRun,
  readHistory,
  readTrials,
  renderReport,
  summarizeHistory,
} from '../src/index.js';
import { summaryRuns } from '../src/model/summary.js';
import { cli, evalOf, useFixtures, visibleText } from './helpers.js';

const HASH = `sha256:${'ab'.repeat(32)}`;
const OTHER_HASH = `sha256:${'cd'.repeat(32)}`;
const SETTINGS_HASH = `sha256:${'ef'.repeat(32)}`;

/** What `metricJudge(faithfulnessV1, …)` records in `data.judge`. A history from before `promptSource` has none. */
const OLD = {
  model: 'fake:judge',
  template: 'faithfulness@1',
  promptHash: HASH,
  settingsHash: SETTINGS_HASH,
};
const RECORDS = {
  old: OLD,
  builtIn: { ...OLD, promptSource: 'built-in' },
  // An override that has the text of the template: the prompt hash is the one of the built-in judge.
  override: { ...OLD, promptSource: 'override' },
  overrideAgain: { ...OLD, promptSource: 'override' },
  overrideOtherText: { ...OLD, promptSource: 'override', promptHash: OTHER_HASH },
};
/** An override whose prompt hash is the same because its system prompt is the same, and its user text is another. */
const USER_TEXTS = {
  overrideUserA: '<q>{{request}}</q>',
  overrideUserB: '<question>{{request}}</question>',
};
type Name = keyof typeof RECORDS | keyof typeof USER_TEXTS;

/** A run of one case, scored by a judge that records `record` in `data.judge`. */
async function judgedRun(dir: string, record: Record<string, unknown>): Promise<void> {
  await runEval(
    {
      name: 'judged',
      dataset: { cases: [{ id: 'c', input: 'q' }] },
      task: () => 'a',
      scorers: [
        {
          name: 'faithfulness',
          version: 'faithfulness@1',
          score: () => ({ value: 1, pass: true, data: { judge: record } }),
        },
      ],
    },
    { reporters: [jsonlFile({ dir })] },
  );
}

describe('the prompt source of a judge', () => {
  let dir: string;
  const runs = {} as Record<Name, HistoryRun[]>;

  useFixtures('evalmany-prompt-source-', async (made) => {
    dir = made;
    for (const [name, record] of Object.entries(RECORDS)) {
      await judgedRun(join(made, name), record);
      runs[name as Name] = (await readHistory([join(made, name)])).runs;
    }
    // `metricJudge` also records the hash of the user text of an override in its settings, and the
    // settings hash covers it.
    for (const [name, user] of Object.entries(USER_TEXTS)) {
      const userTemplateHash = `sha256:${await sha256Hex(user)}`;
      const settings = { temperature: null, evidence: 'fields@1', userTemplateHash };
      const settingsHash = `sha256:${await sha256Hex(canonicalJson(settings))}`;
      await judgedRun(join(made, name), {
        ...OLD,
        promptSource: 'override',
        userTemplateHash,
        settingsHash,
      });
      runs[name as Name] = (await readHistory([join(made, name)])).runs;
    }
  });

  const differences = (base: Name, head: Name) =>
    evalOf('judged', compareRuns(runs[base], runs[head])).differences;

  it('is built-in for a history that records none, so an upgrade changes no comparison', () => {
    expect(differences('old', 'builtIn')).toEqual([]);
    expect(differences('builtIn', 'old')).toEqual([]);
  });

  it('tells two overrides apart that differ in the user text only: the settings hash changes', async () => {
    // The system prompt, and so the prompt hash, are the same.
    const [change, ...others] = differences('overrideUserA', 'overrideUserB');
    expect(others).toEqual([]);
    expect(change).toMatchObject({ kind: 'judge', name: 'faithfulness settings hash' });
    const { code, stdout } = await cli(
      'compare',
      join(dir, 'overrideUserA'),
      join(dir, 'overrideUserB'),
      '--by=',
    );
    expect(code).toBe(0);
    expect(stdout).toContain('judge faithfulness settings hash: sha256:');
  });
  it('tells an override from the built-in prompt, also when the text is the same', () => {
    // The template, the model and both hashes are equal: only the source differs.
    const source = { kind: 'judge', name: 'faithfulness prompt source' };
    expect(differences('builtIn', 'override')).toEqual([
      { ...source, base: 'built-in', head: 'override' },
    ]);
    expect(differences('override', 'builtIn')).toEqual([
      { ...source, base: 'override', head: 'built-in' },
    ]);
    // A history that records none is built-in.
    expect(differences('old', 'override')).toEqual([
      { ...source, base: 'built-in', head: 'override' },
    ]);
  });

  it('compares two overrides by their prompt hash', () => {
    expect(differences('override', 'overrideAgain')).toEqual([]);
    const names = (base: Name, head: Name) => differences(base, head).map(({ name }) => name);
    expect(names('override', 'overrideOtherText')).toEqual(['faithfulness prompt hash']);
    expect(names('builtIn', 'overrideOtherText')).toEqual([
      'faithfulness prompt hash',
      'faithfulness prompt source',
    ]);
  });

  it('is shown by the compare command next to the prompt hash', async () => {
    const base = join(dir, 'builtIn');
    const { code, stdout } = await cli('compare', base, join(dir, 'overrideOtherText'), '--by=');
    expect(code).toBe(0);
    expect(stdout).toContain(
      'judge faithfulness prompt hash: sha256:abababababab… → sha256:cdcdcdcdcdcd…',
    );
    expect(stdout).toContain('judge faithfulness prompt source: built-in → override');
  });

  it('shows an override as the template and the prompt hash on the page of a run, and no source for a built-in prompt', async () => {
    const pageText = async (name: Name) => {
      const summary = summarizeHistory(runs[name], { by: [] });
      return visibleText(renderReport(summary, 'html', await readTrials(summaryRuns(summary))));
    };
    expect(await pageText('override')).toContain(
      'Judge: template faithfulness@1 · override sha256:abababababab… · model fake:judge · prompt hash sha256:abababababab…',
    );
    for (const name of ['old', 'builtIn'] as const) {
      const text = await pageText(name);
      expect(text, name).toContain(
        'Judge: template faithfulness@1 · model fake:judge · prompt hash sha256:abababababab…',
      );
      expect(text, name).not.toContain('override');
    }
  });
});
