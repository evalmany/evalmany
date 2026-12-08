// The options of the command in a process of its own, with a fake model module: the summary that it
// prints, the pilot, the folders of fixtures and the calls at the same time. No paid client runs.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PILOT_CASES, PILOT_RECIPES, recipeOf } from '../recipes.ts';
import { readSpec, realFixture } from './support.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const script = fileURLToPath(new URL('../calibrate.ts', import.meta.url));

/** Runs `body` in a folder of its own, and removes the folder after it. */
async function inFolder(body: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'trialkit-cli-options-'));
  try {
    await body(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * A model module that passes every verdict, says `sufficient`, counts each call in `calls.txt` and
 * writes the most calls that were open at once to `peak.txt`. It yields to the event loop only.
 */
async function writeModule(directory: string): Promise<string> {
  const modulePath = join(directory, 'model.mjs');
  await writeFile(
    modulePath,
    `
import { appendFileSync, writeFileSync } from 'node:fs';
import { recipeOf } from ${JSON.stringify(new URL('../recipes.ts', import.meta.url).href)};
let open = 0;
let peak = 0;
export const settings = {};
export const model = {
  id: 'fake:cli',
  async generate(request) {
    open += 1;
    peak = Math.max(peak, open);
    appendFileSync(new URL('./calls.txt', import.meta.url), 'call\\n');
    await new Promise((done) => setImmediate(done));
    open -= 1;
    writeFileSync(new URL('./peak.txt', import.meta.url), String(peak));
    const label = recipeOf(request.jsonSchema.name).template.labels?.[0];
    const json = label ? { reason: 'Fake.', label } : { reason: 'Fake.', pass: true };
    return { text: '', model: 'fake-reply', json, usage: { inputTokens: 5, outputTokens: 2, reasoningTokens: 1, cost: 0.001 } };
  },
};
`,
  );
  return modulePath;
}

/** A folder with the real fixtures of the three recipes of the pilot, 30 cases in each split. */
async function writeRealFolder(directory: string): Promise<string> {
  const folder = join(directory, 'real');
  await mkdir(folder);
  for (const id of PILOT_RECIPES) {
    const name = `${id}.v${recipeOf(id).template.version}.json`;
    await writeFile(join(folder, name), `${JSON.stringify(realFixture(id), null, 2)}\n`);
  }
  return folder;
}

function run(args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 120_000,
  });
  expect(result.error).toBeUndefined();
  return result;
}

const readNumber = async (file: string) => Number(await readFile(file, 'utf8'));

async function callsOf(directory: string): Promise<number> {
  const file = join(directory, 'calls.txt');
  if (!existsSync(file)) return 0;
  return (await readFile(file, 'utf8')).split('\n').filter(Boolean).length;
}

describe('the pilot, the folders and the calls at the same time', () => {
  it('runs 20 development cases of three recipes: 60 calls, no freeze, no smoke note', async () => {
    await inFolder(async (directory) => {
      const modulePath = await writeModule(directory);
      const folder = await writeRealFolder(directory);
      const report = join(directory, 'report.json');
      const result = run([modulePath, 'pilot', report, '--fixtures', folder, '--concurrency', '4']);
      expect(result.status, result.stderr).toBe(0);
      const saved = JSON.parse(await readFile(report, 'utf8')) as {
        split: string;
        complete: boolean;
        reports: { id: string; n: number; usage: { reasoningTokens: number; cost: number } }[];
      };
      expect(saved.split).toBe('pilot');
      expect(saved.complete).toBe(true);
      expect(saved.reports.map(({ id }) => id)).toEqual([
        'faithfulness',
        'context-sufficiency',
        'citation-grounding',
      ]);
      for (const item of saved.reports) {
        expect(item.n).toBe(PILOT_CASES);
        expect(item.usage.reasoningTokens).toBe(PILOT_CASES);
        expect(item.usage.cost).toBeCloseTo(PILOT_CASES * 0.001, 12);
      }
      expect(await callsOf(directory)).toBe(3 * PILOT_CASES);
      expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
      expect(result.stdout).toContain(
        'faithfulness: tokens in 100, out 40, reasoning 20, cost $0.0200',
      );
      expect(result.stdout).toContain(`Saved ${report}. Inspect every disagreement.\n`);
      expect(result.stdout).not.toContain('smoke calibration');
    });
  });

  it.each([
    [undefined, 1],
    ['4', 4],
  ])('with --concurrency %s a development run has %s calls open at most', async (value, peak) => {
    await inFolder(async (directory) => {
      const modulePath = await writeModule(directory);
      const folder = await writeRealFolder(directory);
      const args = [
        modulePath,
        'development',
        join(directory, 'freeze.json'),
        join(directory, 'r.json'),
      ];
      const result = run([
        ...args,
        '--fixtures',
        folder,
        ...(value ? ['--concurrency', value] : []),
      ]);
      expect(result.status, result.stderr).toBe(0);
      expect(await readNumber(join(directory, 'peak.txt'))).toBe(peak);
      // 30 development cases of each of three recipes, and the freeze of the folder that it read.
      expect(await callsOf(directory)).toBe(90);
      const freeze = JSON.parse(await readFile(join(directory, 'freeze.json'), 'utf8')) as {
        recipes: { id: string }[];
      };
      expect(freeze.recipes.map(({ id }) => id)).toEqual([
        'faithfulness',
        'context-sufficiency',
        'citation-grounding',
      ]);
    });
  });

  it.each([
    [['--concurrency', '0'], '--concurrency must be an integer from 1 to 32, got "0"'],
    [['--concurrency', 'many'], '--concurrency must be an integer from 1 to 32, got "many"'],
    [['--trials', '0'], '--trials must be an odd integer from 1 to 9, got "0"'],
    [['--trials', '2'], '--trials must be an odd integer from 1 to 9, got "2"'],
    [['--trials', '1.5'], '--trials must be an odd integer from 1 to 9, got "1.5"'],
    [['--trials', '11'], '--trials must be an odd integer from 1 to 9, got "11"'],
    [['--trials'], '--trials needs a value'],
    [['--trials', '3', '--trials', '5'], '--trials is given twice'],
    [['--fast'], 'Unknown option "--fast"'],
    [['--fixtures'], '--fixtures needs a value'],
  ])('refuses the option %j before it loads the module', async (options, message) => {
    await inFolder(async (directory) => {
      const modulePath = join(directory, 'model.mjs');
      await writeFile(modulePath, 'throw new Error("the module must not load");');
      const report = join(directory, 'report.json');
      const result = run([modulePath, 'pilot', report, ...options]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(message);
      expect(result.stderr).not.toContain('the module must not load');
      expect(existsSync(report)).toBe(false);
    });
  });

  it('refuses a folder that is no folder before it loads the module', async () => {
    await inFolder(async (directory) => {
      const modulePath = join(directory, 'model.mjs');
      await writeFile(modulePath, 'throw new Error("the module must not load");');
      const missing = join(directory, 'missing');
      const result = run([
        modulePath,
        'pilot',
        join(directory, 'report.json'),
        '--fixtures',
        missing,
      ]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('--fixtures must name a folder');
      expect(result.stderr).not.toContain('the module must not load');
    });
  });

  it('refuses one file for the freeze and the report before it loads the module', async () => {
    await inFolder(async (directory) => {
      const modulePath = join(directory, 'model.mjs');
      await writeFile(modulePath, 'throw new Error("the module must not load");');
      const file = join(directory, 'same.json');
      // The same path, and the same path spelled through another folder.
      for (const other of [file, [directory, 'x', '..', 'same.json'].join(sep)]) {
        const result = run([modulePath, 'development', file, other]);
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('FREEZE_JSON and REPORT_JSON must name different files');
        expect(result.stderr).not.toContain('the module must not load');
        expect(existsSync(file)).toBe(false);
      }
    });
  });

  it('refuses a pilot that needs a recipe the folder lacks, before it reserves the report', async () => {
    await inFolder(async (directory) => {
      const modulePath = await writeModule(directory);
      const folder = join(directory, 'real');
      await mkdir(folder);
      const id = 'faithfulness';
      const name = `${id}.v${recipeOf(id).template.version}.json`;
      await writeFile(join(folder, name), `${JSON.stringify(realFixture(id), null, 2)}\n`);
      const report = join(directory, 'report.json');
      const result = run([modulePath, 'pilot', report, '--fixtures', folder]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(
        'pilot needs a fixture of each of faithfulness, citation-grounding, context-sufficiency; missing: citation-grounding, context-sufficiency',
      );
      expect(existsSync(report)).toBe(false);
      expect(await callsOf(directory)).toBe(0);
    });
  });
});

describe('trial counts through the command', () => {
  it('freezes three trials for development and holdout, and refuses a different count before calls', async () => {
    await inFolder(async (directory) => {
      const modulePath = await writeModule(directory);
      const folder = await writeRealFolder(directory);
      const freeze = join(directory, 'freeze.json');
      const options = ['--fixtures', folder, '--concurrency', '4', '--trials', '3'];
      for (const mode of ['development', 'holdout']) {
        const path = join(directory, `${mode}.json`);
        const result = run([modulePath, mode, freeze, path, ...options]);
        expect(result.status, result.stderr).toBe(0);
        const report = JSON.parse(await readFile(path, 'utf8'));
        expect(report.trials).toBe(3);
        expect(report.complete).toBe(true);
        for (const item of report.reports) {
          expect(item.trials).toBe(3);
          expect(item.trialAgreement).toEqual({ n: 30, unanimous: 30, rate: 1 });
          expect(item.trialResults).toHaveLength(30);
          expect(
            item.trialResults.every(
              (row: { judgeLabels: unknown[] }) => row.judgeLabels.length === 3,
            ),
          ).toBe(true);
          expect(item.usage.inputTokens).toBe(450);
          expect(item.usage.cost).toBeCloseTo(0.09, 12);
        }
        expect(result.stdout).toContain('faithfulness: trials 3, unanimous 1.000 (30/30)');
      }
      expect(await callsOf(directory)).toBe(540);
      expect(await readNumber(join(directory, 'peak.txt'))).toBe(4);
      const frozen = await readFile(freeze, 'utf8');
      expect(JSON.parse(frozen).trials).toBe(3);
      const refused = join(directory, 'refused.json');
      const result = run([
        modulePath,
        'holdout',
        freeze,
        refused,
        '--fixtures',
        folder,
        '--trials',
        '5',
      ]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('do not tune on holdout');
      expect(existsSync(refused)).toBe(false);
      expect(await callsOf(directory)).toBe(540);
      expect(await readFile(freeze, 'utf8')).toBe(frozen);
    });
  });

  it('matches the origin/main freeze and report bytes with implicit and explicit one trial', async () => {
    await inFolder(async (directory) => {
      const modulePath = await writeModule(directory);
      const golden = readSpec<{ freeze: string; report: string }>(
        'metric-recipes/single-trial-typescript.json',
      );
      for (const [name, options] of [
        ['default', []],
        ['explicit', ['--trials', '1']],
      ] as const) {
        const result = run([
          modulePath,
          'development',
          join(directory, `${name}-freeze.json`),
          join(directory, `${name}-report.json`),
          ...options,
        ]);
        expect(result.status, result.stderr).toBe(0);
        for (const part of ['freeze', 'report'] as const) {
          expect(await readFile(join(directory, `${name}-${part}.json`))).toEqual(
            Buffer.from(golden[part], 'utf8'),
          );
        }
      }
      expect(await callsOf(directory)).toBe(724);
    });
  });

  it('fails the run when one trial errors despite the other two agreeing', async () => {
    await inFolder(async (directory) => {
      const modulePath = await writeModule(directory);
      const text = await readFile(modulePath, 'utf8');
      await writeFile(
        modulePath,
        text
          .replace('let open = 0;', 'let open = 0; let calls = 0;')
          .replace('open += 1;', 'if (++calls === 2) throw new Error("offline trial"); open += 1;'),
      );
      const folder = await writeRealFolder(directory);
      const report = join(directory, 'failed.json');
      const result = run([
        modulePath,
        'development',
        join(directory, 'freeze.json'),
        report,
        '--fixtures',
        folder,
        '--trials',
        '3',
      ]);
      expect(result.status).not.toBe(0);
      const failure = JSON.parse(await readFile(report, 'utf8'));
      expect(failure.error).toContain(
        'require every case scored or, in hybrid mode, unassessed; at least one assessed case; zero errors',
      );
      const first = failure.completed[0];
      expect(first.n).toBe(29);
      expect(first.errors).toHaveLength(1);
      expect(first.trialResults[0].judgeLabels).toEqual([true, null, true]);
      expect(first.trialAgreement).toEqual({ n: 29, unanimous: 29, rate: 1 });
    });
  });
});
