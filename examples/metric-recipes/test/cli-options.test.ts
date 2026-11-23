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
import { realFixture } from './support.ts';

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
    const label = request.jsonSchema.name === 'context-sufficiency' ? 'sufficient' : undefined;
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
