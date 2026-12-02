import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const adapter = new URL('../src/index.ts', import.meta.url).href;
const imports = `import { describeEval } from ${JSON.stringify(adapter)};`;
const declare = (marker: string) => `describeEval('shared identity', {
  task: (value) => value,
  labels: { revision: '1' },
  reporters: [{ onEvent(event) {
    if (event.type === 'RunCompleted') console.log('RECORDED', event.runId, event.summary.cases.pass);
  } }],
}, (it) => it('ran', () => console.log(${marker})));`;
const helper = `${imports}
export const add = (marker) => { ${declare('marker')} };`;
const throughHelper = `import { add } from './helper.mjs';
${declare("'FIRST_BODY'")}
add('DUPLICATE_BODY');`;

async function runFiles(
  sources: Record<string, string>,
  { flags = [], isolation = 'process' }: { flags?: string[]; isolation?: 'process' | 'none' } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'trialkit-node-identity-'));
  try {
    const files = [];
    for (const [name, source] of Object.entries(sources)) {
      const file = join(dir, name);
      await writeFile(file, source);
      if (name.endsWith('.test.mjs')) files.push(file);
    }
    let args = ['--test', '--test-reporter=tap', ...flags, ...files];
    if (isolation === 'none') {
      const driver = join(dir, 'runner.mjs');
      await writeFile(
        driver,
        `import { run } from 'node:test';
         import { tap } from 'node:test/reporters';
         const results = run({ files: ${JSON.stringify(files)}, isolation: 'none' });
         results.on('test:fail', () => { process.exitCode = 1; });
         results.compose(tap).pipe(process.stdout);`,
      );
      args = [driver];
    }
    const result = spawnSync(process.execPath, args, {
      cwd: dir,
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    return result;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function expectDuplicate(source: string, flags: string[] = []): Promise<void> {
  const result = await runFiles(
    {
      'duplicate.test.mjs': `${imports}\n${source}`,
      'helper.mjs': helper,
    },
    { flags },
  );
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toMatch(/^not ok \d+ - .*duplicate\.test\.mjs/m);
  expect(result.stdout).toContain('eval "shared identity" has two suites with the same labels');
  expect(result.stdout).not.toContain('DUPLICATE_BODY');
}

it.each([
  ['through a helper', throughHelper],
  [
    'with no stack frames',
    `const limit = Error.stackTraceLimit;
Error.stackTraceLimit = 0;
${declare("'FIRST_BODY'")}
${declare("'DUPLICATE_BODY'")}
Error.stackTraceLimit = limit;`,
  ],
])('fails an unfiltered node --test run for a duplicate %s', async (_variant, source) => {
  await expectDuplicate(source);
});

it.each([
  ['a case-name filter', '--test-name-pattern=ran$'],
  ['a filter that selects nothing', '--test-name-pattern=unmatched$'],
  ['a skip filter that excludes both suites', '--test-skip-pattern=^shared identity$'],
])('fails a node --test run with %s', async (_variant, flag) => {
  await expectDuplicate(throughHelper, [flag]);
});

it('throws from the duplicate declaration before any test is selected', async () => {
  const result = await runFiles({
    'caught.test.mjs': `${imports}
import assert from 'node:assert/strict';
import { add } from './helper.mjs';
${declare("'FIRST_BODY'")}
assert.throws(() => add('DUPLICATE_BODY'), {
  name: 'TypeError',
  message: /has two suites with the same labels/,
});`,
    'helper.mjs': helper,
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain('FIRST_BODY');
  expect(result.stdout).not.toContain('DUPLICATE_BODY');
});

it('lets separate files in one process declare through the same helper', async () => {
  const result = await runFiles(
    {
      'first.test.mjs': `import { add } from './helper.mjs'; add('FIRST_BODY');`,
      'second.test.mjs': `import { add } from './helper.mjs'; add('SECOND_BODY');`,
      'helper.mjs': helper,
    },
    { isolation: 'none' },
  );
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const ids = [...result.stdout.matchAll(/RECORDED ([\w-]+) 1/g)].map((match) => match[1]);
  expect(ids).toHaveLength(2);
  expect(new Set(ids).size).toBe(2);
});
