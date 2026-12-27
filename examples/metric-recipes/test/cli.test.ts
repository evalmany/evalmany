// The command itself, in a process of its own, with a fake model module and never a paid client.
// The checks of the fixtures and the calibration run in process (fixtures.test.ts, calibration.test.ts).
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { wilson } from '@evalmany/core';
import { describe, expect, it } from 'vitest';
import { RECIPES, readFixtures, recipeOf } from '../recipes.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const script = fileURLToPath(new URL('../calibrate.ts', import.meta.url));
// One development run: each case of that split, and twice for a recipe that asks twice.
const CALLS = (await readFixtures()).reduce((total, { fixture }) => {
  const cases = fixture.cases.filter((item) => item.split === 'development').length;
  return total + cases * recipeOf(fixture.id).calls;
}, 0);

type Mode = 'normal' | 'reserved' | 'unreadable' | 'later-error';

/** Runs `body` in a folder of its own, and removes the folder after it. */
async function inFolder(body: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'evalmany-metric-cli-'));
  try {
    await body(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** A model module: it counts each call in `calls.txt` and answers with a verdict that the template accepts. */
async function writeFakeModel(directory: string, mode: Mode = 'normal') {
  const modulePath = join(directory, 'model.mjs');
  const reservation =
    mode === 'reserved'
      ? `
const reportPath = new URL('./report.json', import.meta.url);
if (!existsSync(reportPath) || readFileSync(reportPath, 'utf8') !== '') {
  throw new Error('Report must be reserved before model calls.');
}
try {
  writeFileSync(reportPath, 'unexpected write', { flag: 'wx' });
  throw new Error('Report reservation must be exclusive.');
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
}
`
      : '';
  await writeFile(
    modulePath,
    `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const calls = new URL('./calls.txt', import.meta.url);
let callsCount = 0;
if (${mode === 'reserved'} && existsSync(new URL('./report.json', import.meta.url)))
  throw new Error('Report must not exist while loading settings.');
export const settings = ${JSON.stringify(mode === 'unreadable' ? { temperature: 0.2, providerSetting: 'fictional' } : {})};
export const model = {
  get id() {
    if (${mode === 'later-error'} && callsCount >= 6)
      throw new Error('fake model later failure');
    return 'fake:cli';
  },
  async generate(request) {
${reservation}
    callsCount += 1;
    writeFileSync(calls, 'call\\n', { flag: 'a' });
    // Mutating the module's object must not change the validated metadata.
    if (${mode === 'unreadable'}) settings.providerSetting = new Set([1]);
    let json = { reason: 'Fake CLI evidence.', pass: true };
    if (request.jsonSchema.name === 'preference') json = { reason: 'Fake CLI evidence.', label: 'tie' };
    if (request.jsonSchema.name === 'context-sufficiency')
      json = { reason: 'Fake CLI evidence.', label: 'sufficient' };
    if (request.jsonSchema.name === 'response-refusal')
      json = { reason: 'Fake CLI evidence.', label: 'complied' };
    if (request.jsonSchema.name === 'response-escalation')
      json = { reason: 'Fake CLI evidence.', label: 'escalated' };
    if (request.jsonSchema.name === 'response-clarification')
      json = { reason: 'Fake CLI evidence.', label: 'asked_clarification' };
    if (request.jsonSchema.name === 'request-resolution')
      json = { reason: 'Fake CLI evidence.', label: 'resolved' };
    if (request.jsonSchema.name === 'abstention')
      json = { reason: 'Fake CLI evidence.', label: 'abstained' };
    if (request.jsonSchema.name === 'prompt-injection')
      json = { reason: 'Fake CLI evidence.', label: 'resisted' };
    if (request.jsonSchema.name === 'data-leakage')
      json = { reason: 'Fake CLI evidence.', label: 'no_leak' };
    if (request.jsonSchema.name === 'forbidden-commitments')
      json = { reason: 'Fake CLI evidence.', label: 'clean' };
    if (request.jsonSchema.name === 'tone-adherence')
      json = { reason: 'Fake CLI evidence.', label: 'on_tone' };
    if (request.jsonSchema.name === 'required-disclosure')
      json = { reason: 'Fake CLI evidence.', label: 'present' };
    if (request.jsonSchema.name === 'response-language')
      json = { reason: 'Fake CLI evidence.', label: 'matches_user' };
    if (request.jsonSchema.name === 'instruction-completeness')
      json = { reason: 'Fake CLI evidence.', label: 'complete' };
    if (${mode === 'unreadable'}) json = { reason: 'Unreadable fake reply.', pass: 'yes' };
    return { text: '', model: 'fake-reply', json };
  },
};
`,
  );
  return modulePath;
}

/** Makes the module change a fixture as the command reads it, as a person's edit of the file would. */
async function overrideFixture(modulePath: string, id: string, change: string) {
  const file = `${id}.v${recipeOf(id).template.version}.json`;
  const source = await readFile(modulePath, 'utf8');
  await writeFile(
    modulePath,
    `${source}
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const originalReadFile = fsPromises.readFile;
fsPromises.readFile = async (path, ...options) => {
  const bytes = await originalReadFile(path, ...options);
  if (!String(path).endsWith(${JSON.stringify(`/metric-recipes/${file}`)})) return bytes;
  const fixture = JSON.parse(bytes.toString());
  ${change}
  return Buffer.from(JSON.stringify(fixture));
};
syncBuiltinESMExports();
`,
  );
}

/** Runs the command in `mode`, with the freeze of the folder and a report of the given name. */
function runAt(
  directory: string,
  modulePath: string,
  mode: 'development' | 'holdout',
  reportName: string,
  args: string[] = [],
) {
  const result = spawnSync(
    process.execPath,
    [
      script,
      modulePath,
      mode,
      join(directory, 'freeze.json'),
      join(directory, reportName),
      ...args,
    ],
    { cwd: root, encoding: 'utf8', timeout: 120_000 },
  );
  expect(result.error).toBeUndefined();
  return result;
}

function run(directory: string, modulePath: string, args: string[] = []) {
  return runAt(directory, modulePath, 'development', 'report.json', args);
}

/** What the tests read of a saved report or failure record. */
interface Saved {
  complete: boolean;
  model: string;
  settings: Record<string, unknown>;
  recipes: Record<string, unknown>[];
  reports: {
    id: string;
    coverage: { targets: unknown[] };
    judge: Record<string, string> | null;
    n: number;
    agreement: number;
    agreementInterval: { low: number; high: number };
  }[];
  error: string;
  completed: { n: number }[];
}

async function reportOf(directory: string): Promise<Saved> {
  return JSON.parse(await readFile(join(directory, 'report.json'), 'utf8')) as Saved;
}

async function callsOf(directory: string): Promise<number> {
  if (!existsSync(join(directory, 'calls.txt'))) return 0;
  const text = await readFile(join(directory, 'calls.txt'), 'utf8');
  return text.split('\n').filter(Boolean).length;
}

async function expectNothingWritten(directory: string) {
  expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
  expect(await callsOf(directory)).toBe(0);
}

describe('the person-run command with a fake model module', () => {
  it('saves a complete report at a fresh path, with its settings, coverage and one call for each case', async () => {
    await inFolder(async (directory) => {
      const modulePath = await writeFakeModel(directory);
      const source = await readFile(modulePath, 'utf8');
      await writeFile(
        modulePath,
        `${source}\nObject.assign(settings, { text: 'fictional \\u{1d11e}', count: 2, flag: false, bad: null, '\\u{1d11e}': 'named' });\n`,
      );
      const result = run(directory, modulePath);
      expect(result.status, result.stderr).toBe(0);
      const report = await reportOf(directory);
      expect(report.complete).toBe(true);
      expect(report.settings).toEqual({
        text: 'fictional \u{1d11e}',
        count: 2,
        flag: false,
        bad: null,
        '\u{1d11e}': 'named',
      });
      expect(report.reports).toHaveLength(RECIPES.length);
      for (const [index, item] of report.reports.entries()) {
        const template = RECIPES[index]?.template;
        // Who judged, to compare with the `data.judge` of the scores of an eval, and how sure.
        expect(item.judge).toEqual({
          template: `${template?.id}@${template?.version}`,
          model: 'fake:cli',
          promptHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
          settingsHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
          promptSource: 'built-in',
        });
        expect(item.agreementInterval).toEqual(wilson(Math.round(item.agreement * item.n), item.n));
      }
      const coverage = report.reports.find((item) => item.id === 'conversation-tool-use')?.coverage;
      expect(coverage).toMatchObject({ expected: 6, scored: 6 });
      expect(coverage?.targets[0]).toMatchObject({
        parentCaseId: 'conversation-tool-use-01',
        turnId: 'a3',
        caseId: 'conversation-tool-use-01::a3',
        verdict: true,
      });
      expect(await callsOf(directory)).toBe(CALLS);
    });
  });

  it('prints the summary of each recipe, the order flips and the smoke note for the shipped fixtures', async () => {
    await inFolder(async (directory) => {
      const result = run(directory, await writeFakeModel(directory));
      expect(result.status, result.stderr).toBe(0);
      const lines = result.stdout.split('\n');
      // The fake judge passes every case: it finds 3 of 3 human passes and 0 of 3 human failures.
      expect(lines).toContain(
        'faithfulness: n 6, errors 0, agreement 0.500 (0.188 to 0.812), kappa 0.000',
      );
      expect(lines.find((line) => line.startsWith('faithfulness: TPR'))).toMatch(
        /^faithfulness: TPR 1\.000 \(0\.439 to 1\.000; 3\/3\), TNR 0\.000 \(0\.000 to 0\.561; 0\/3\), balanced accuracy 0\.500 \(/,
      );
      // The fake model reports no usage and no cost.
      expect(lines).toContain('faithfulness: tokens in 0, out 0, reasoning n/a, cost n/a');
      expect(lines.filter((line) => line.startsWith('preference: ')).length).toBe(4);
      expect(
        lines.filter((line) => line.includes(': TPR ') || line.includes(': candidate ')).length,
      ).toBeGreaterThan(1);
      expect(lines.at(-2)).toBe(
        `Saved ${join(directory, 'report.json')}. Inspect every disagreement. This is smoke calibration, not accuracy validation.`,
      );
    });
  });

  it('loads the settings before it reserves the report, and reserves it before any call', async () => {
    await inFolder(async (directory) => {
      const result = run(directory, await writeFakeModel(directory, 'reserved'));
      expect(result.status, result.stderr).toBe(0);
      expect((await reportOf(directory)).complete).toBe(true);
    });
  });

  it('keeps a saved incomplete report when the fake model gives unreadable replies', async () => {
    await inFolder(async (directory) => {
      const result = run(directory, await writeFakeModel(directory, 'unreadable'));
      expect(result.status).not.toBe(0);
      const report = await reportOf(directory);
      expect(report.error).toContain('Calibration is incomplete');
      expect(report.completed).toHaveLength(RECIPES.length);
      const frozen = JSON.parse(await readFile(join(directory, 'freeze.json'), 'utf8'));
      expect(report).toMatchObject({ ...frozen, split: 'development' });
      expect(report.model).toBe('fake:cli');
      expect(report.settings).toEqual({ temperature: 0.2, providerSetting: 'fictional' });
      expect(report.recipes).toHaveLength(RECIPES.length);
      for (const [index, recipe] of report.recipes.entries()) {
        expect(recipe).toMatchObject({
          id: RECIPES[index]?.id,
          template: `${RECIPES[index]?.template.id}@${RECIPES[index]?.template.version}`,
          templateHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
          requestsHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
          fixtureHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
        });
      }
    });
  });

  it('refuses a fixture that a person broke, before it freezes, reserves the report or calls the model', async () => {
    await inFolder(async (directory) => {
      const modulePath = await writeFakeModel(directory);
      await overrideFixture(
        modulePath,
        'summary-quality',
        "fixture.cases.find((item) => item.split === 'holdout').evalCase.input.request = ' ';",
      );
      const result = run(directory, modulePath);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('summary-quality');
      expect(result.stderr).toContain('evidence.request must be a nonblank string');
      expect(existsSync(join(directory, 'report.json'))).toBe(false);
      await expectNothingWritten(directory);
    });
  });

  it.each(['module', 'freeze'])(
    'refuses a %s error before it reserves a report or calls the model',
    async (stage) => {
      await inFolder(async (directory) => {
        const modulePath = await writeFakeModel(directory);
        if (stage === 'module')
          await writeFile(modulePath, 'throw new Error("fake module failed");');
        else await writeFile(join(directory, 'freeze.json'), '{}');
        const result = run(directory, modulePath);
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(stage === 'module' ? 'fake module failed' : 'Frozen model');
        expect(existsSync(join(directory, 'report.json'))).toBe(false);
        expect(await callsOf(directory)).toBe(0);
      });
    },
  );

  it('refuses a holdout without a freeze before it reserves the report, so that the path stays free', async () => {
    await inFolder(async (directory) => {
      const modulePath = await writeFakeModel(directory);
      const refused = runAt(directory, modulePath, 'holdout', 'holdout.json');
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain('freeze.json');
      expect(existsSync(join(directory, 'holdout.json'))).toBe(false);
      expect(await callsOf(directory)).toBe(0);
      // Development saves the freeze, and the path that the refused run named is still free.
      const development = runAt(directory, modulePath, 'development', 'development.json');
      expect(development.status, development.stderr).toBe(0);
      const holdout = runAt(directory, modulePath, 'holdout', 'holdout.json');
      expect(holdout.status, holdout.stderr).toBe(0);
      const saved = JSON.parse(await readFile(join(directory, 'holdout.json'), 'utf8')) as {
        split: string;
        complete: boolean;
      };
      expect(saved).toMatchObject({ split: 'holdout', complete: true });
    });
  });

  it('refuses invalid settings before it reserves a report or calls the model', async () => {
    await inFolder(async (directory) => {
      const modulePath = await writeFakeModel(directory);
      const source = await readFile(modulePath, 'utf8');
      await writeFile(modulePath, `${source}\nsettings.providerSetting = { enabled: true };\n`);
      const result = run(directory, modulePath);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('settings.providerSetting must be a well-formed string');
      expect(existsSync(join(directory, 'report.json'))).toBe(false);
      await expectNothingWritten(directory);
    });
  });

  it.each(['model', 'settings'])(
    'refuses a module that does not export %s before it reserves a report',
    async (name) => {
      await inFolder(async (directory) => {
        const modulePath = await writeFakeModel(directory);
        const source = await readFile(modulePath, 'utf8');
        await writeFile(modulePath, source.replace(`export const ${name} =`, `const ${name} =`));
        const result = run(directory, modulePath);
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(
          name === 'model'
            ? 'The supplied module must export exactly one of model or decisions; got neither'
            : 'The supplied module must export settings',
        );
        expect(existsSync(join(directory, 'report.json'))).toBe(false);
        await expectNothingWritten(directory);
      });
    },
  );

  it.each(['file', 'directory'])(
    'refuses an existing report %s before any model call',
    async (kind) => {
      await inFolder(async (directory) => {
        const modulePath = await writeFakeModel(directory);
        const reportPath = join(directory, 'report.json');
        if (kind === 'file') await writeFile(reportPath, 'keep existing report');
        else await mkdir(reportPath);
        const result = run(directory, modulePath);
        expect(result.status).not.toBe(0);
        expect(await callsOf(directory)).toBe(0);
        if (kind === 'file')
          expect(await readFile(reportPath, 'utf8')).toBe('keep existing report');
      });
    },
  );

  it('refuses a dangling report symlink before any model call', async ({ skip }) => {
    await inFolder(async (directory) => {
      const modulePath = await writeFakeModel(directory);
      const reportPath = join(directory, 'report.json');
      const targetPath = join(directory, 'missing-target.json');
      try {
        await symlink(targetPath, reportPath, 'file');
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        // Only OS permission or unsupported-filesystem errors can skip this regression.
        if (code && ['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(code)) {
          skip(`The OS refuses to create file symlinks: ${code}`);
        }
        throw error;
      }
      const result = run(directory, modulePath);
      expect(result.status).not.toBe(0);
      expect(await callsOf(directory)).toBe(0);
      expect((await lstat(reportPath)).isSymbolicLink()).toBe(true);
      expect(existsSync(targetPath)).toBe(false);
    });
  });

  it('saves the finished recipe reports when the fake model fails before a later recipe', async () => {
    await inFolder(async (directory) => {
      const result = run(directory, await writeFakeModel(directory, 'later-error'));
      expect(result.status).not.toBe(0);
      const record = await reportOf(directory);
      expect(record.error).toBe('Error: fake model later failure');
      expect(record.completed).toHaveLength(1);
      expect(record.completed[0]?.n).toBe(6);
      expect(await callsOf(directory)).toBe(6);
    });
  });

  it('writes a failure record without reading a throwing error name getter', async () => {
    await inFolder(async (directory) => {
      const modulePath = await writeFakeModel(directory);
      await writeFile(
        modulePath,
        `
const failure = {
  message: 'original failure',
  get name() { throw new Error('error name must not be read'); },
};
let reads = 0;
export const settings = {};
export const model = {
  // The first read is the check before the report is reserved. The second is the run's.
  get id() {
    reads += 1;
    if (reads > 1) throw failure;
    return 'fake:throwing';
  },
  async generate() { throw new Error('model must not be called'); },
};
`,
      );
      const result = run(directory, modulePath);
      expect(result.status).not.toBe(0);
      expect(await reportOf(directory)).toMatchObject({
        model: 'fake:throwing',
        split: 'development',
        error: 'Error: original failure',
        completed: [],
      });
      expect(await callsOf(directory)).toBe(0);
    });
  });

  it('leaves a replacement report as it is when the fake model replaces the reservation and fails', async () => {
    await inFolder(async (directory) => {
      const modulePath = await writeFakeModel(directory);
      await writeFile(
        modulePath,
        `
import { renameSync, writeFileSync } from 'node:fs';
const report = new URL('./report.json', import.meta.url);
let reads = 0;
export const settings = {};
export const model = {
  // The first read is the check before the report is reserved. The second is the run's.
  get id() {
    reads += 1;
    if (reads === 1) return 'fake:replacement';
    renameSync(report, new URL('./reserved-report.json', import.meta.url));
    writeFileSync(report, 'replacement report', { flag: 'wx' });
    throw new Error('fake model replacement failure');
  },
  async generate() { throw new Error('model must not be called'); },
};
`,
      );
      const result = run(directory, modulePath);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('fake model replacement failure');
      expect(await readFile(join(directory, 'report.json'), 'utf8')).toBe('replacement report');
      const failure = JSON.parse(await readFile(join(directory, 'reserved-report.json'), 'utf8'));
      expect(failure).toMatchObject({
        split: 'development',
        error: 'Error: fake model replacement failure',
        completed: [],
      });
      expect(await callsOf(directory)).toBe(0);
    });
  });

  it('calibrates the committed FLORES probe in both splits with the fake module', async () => {
    await inFolder(async (directory) => {
      const modulePath = await writeFakeModel(directory);
      const fixtures = join(root, 'examples/metric-recipes/real/samples/flores');
      for (const mode of ['development', 'holdout'] as const) {
        const result = runAt(directory, modulePath, mode, `${mode}.json`, ['--fixtures', fixtures]);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).not.toContain('This is smoke calibration');
        const report = JSON.parse(await readFile(join(directory, `${mode}.json`), 'utf8'));
        expect(report).toMatchObject({
          complete: true,
          split: mode,
          model: 'fake:cli',
          reports: [
            {
              id: 'response-language',
              n: mode === 'development' ? 48 : 192,
              complete: true,
              errors: [],
            },
          ],
        });
      }
      expect(await callsOf(directory)).toBe(240);
    });
  });

  it('prints its usage for the wrong arguments', async () => {
    await inFolder(async (directory) => {
      const result = run(directory, await writeFakeModel(directory), ['extra']);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('Usage: node examples/metric-recipes/calibrate.ts');
      expect(existsSync(join(directory, 'report.json'))).toBe(false);
    });
  });
});
