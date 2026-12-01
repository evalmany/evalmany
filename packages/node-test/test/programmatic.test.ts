import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const exec = promisify(execFile);
const adapter = new URL('../src/index.ts', import.meta.url).href;
const core = new URL('../../core/dist/esm/index.js', import.meta.url).href;

it.each([
  { filter: 'testNamePatterns', pattern: 'keep-' },
  { filter: 'testSkipPatterns', pattern: '^programmatic drop$' },
])('does not run excluded cases with default process isolation and $filter', async (options) => {
  const dir = await mkdtemp(join(tmpdir(), 'trialkit-node-filter-'));
  const calls = join(dir, 'calls.txt');
  const events = join(dir, 'events.jsonl');
  const file = join(dir, 'cases.mjs');
  const driver = join(dir, 'runner.mjs');
  try {
    await writeFile(
      file,
      `import { appendFileSync } from 'node:fs';
import { defineEval } from ${JSON.stringify(core)};
import { evalSuite } from ${JSON.stringify(adapter)};
evalSuite(defineEval({
  name: 'programmatic',
  dataset: { id: 'programmatic', cases: ['keep-first', 'drop', 'keep-last'].map(id => ({ id, input: id })) },
  task: async input => { appendFileSync(${JSON.stringify(calls)}, input + '\\n'); return input; },
  scorers: [{ name: 'exact', version: '1', score: () => ({ value: 1, pass: true }) }],
}), {
  concurrency: 2,
  reporters: [{ onEvent: event => appendFileSync(${JSON.stringify(events)}, JSON.stringify(event) + '\\n') }],
});
`,
    );
    await writeFile(
      driver,
      `import { run } from 'node:test';
for await (const event of run({ files: [${JSON.stringify(file)}], ${options.filter}: [${JSON.stringify(options.pattern)}] })) {
  if (event.type === 'test:fail') process.exitCode = 1;
  if (event.type === 'test:pass' || event.type === 'test:fail') console.log(JSON.stringify(event));
}
`,
    );
    const { stdout } = await exec(process.execPath, [driver], { cwd: dir });
    expect(stdout).not.toContain('"name":"drop"');
    expect((await readFile(calls, 'utf8')).trim().split('\n').sort()).toEqual([
      'keep-first',
      'keep-last',
    ]);
    const completed = (await readFile(events, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; caseId?: string })
      .filter((event) => event.type === 'CaseCompleted');
    expect(completed.map((event) => event.caseId).sort()).toEqual(['keep-first', 'keep-last']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
