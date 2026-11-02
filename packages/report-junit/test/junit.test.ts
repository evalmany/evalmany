import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineEval, rate, runEval, type Scorer, tag } from '@trialkit/core';
import { afterAll, describe, expect, it } from 'vitest';
import { junitFile } from '../src/index.js';

const tempDirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'trialkit-junit-'));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true }))));

const equals: Scorer<string, string, string> = {
  name: 'equals',
  version: '1',
  score: ({ output, evalCase }) => {
    const pass = output === evalCase.expected;
    return {
      value: pass ? 1 : 0,
      pass,
      ...(!pass && { reason: `expected ${evalCase.expected}, got ${output}` }),
    };
  },
};

/** One eval with every outcome, two set checks (one passes, one fails), and special characters. */
function mixedEval(name = 'suite <&> "x"') {
  return defineEval({
    name,
    dataset: {
      id: 'mixed',
      cases: [
        { id: 'pass-case', input: 'pass', expected: 'ok', tags: ['safe'] },
        { id: 'fail-case', input: 'fail', expected: 'ok', tags: ['risky'] },
        { id: 'error <&> "case"', input: 'error', expected: 'ok' },
        { id: 'skip-case', input: 'skip', expected: 'ok', skip: 'not ready' },
        { id: 'xfail-case', input: 'fail', expected: 'ok', xfail: 'known bug' },
        { id: 'xpass-case', input: 'pass', expected: 'ok', xfail: 'fixed?' },
      ],
    },
    async task(input: string) {
      // An HTTP error is about infrastructure, so the case ends in `error`.
      if (input === 'error') throw Object.assign(new Error('boom'), { status: 503 });
      if (input === 'pass') return 'ok';
      // Markup, an ampersand, quotes and a control character must come out escaped or dropped.
      return 'wrong <b> & "x"\u0001';
    },
    scorers: [equals],
    checks: [
      rate({ name: 'passing', where: tag('safe') }).atLeast(0.5),
      rate({ name: 'failing', where: tag('risky') }).atLeast(1),
    ],
  });
}

/** The `<testcase>` element whose name attribute is `name`: its opening tag and its body. */
function testcase(xml: string, name: string): string {
  const element = xml
    .split('<testcase ')
    .slice(1)
    .find((chunk) => chunk.includes(` name="${name}"`));
  if (element === undefined) throw new Error(`no testcase named ${name}`);
  const openEnd = element.indexOf('>');
  if (element[openEnd - 1] === '/') return element.slice(0, openEnd + 1);
  return element.slice(0, element.indexOf('</testcase>'));
}

/** The name of each testcase, escaped as it appears in the XML. */
function testcaseNames(xml: string): string[] {
  return [...xml.matchAll(/<testcase classname="[^"]*" name="([^"]*)"/g)].map(
    (match) => match[1] ?? '',
  );
}

async function onlyFile(dir: string): Promise<string> {
  const [file] = await readdir(dir);
  return readFile(join(dir, file ?? ''), 'utf8');
}

describe('junitFile', () => {
  it('writes one suite with a testcase per case and per set check, and the right counts', async () => {
    const dir = await tempDir();
    const result = await runEval(mixedEval(), {
      labels: { model: 'fake:model' },
      reporters: [junitFile({ dir })],
    });
    const [file] = await readdir(dir);
    expect(file).toBe(`suite-x-.${result.runId}.xml`);
    const xml = await onlyFile(dir);

    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n')).toBe(true);
    expect(xml).toMatch(
      /<testsuite name="suite &lt;&amp;&gt; &quot;x&quot;" tests="8" failures="2" errors="1" skipped="2" time="\d+\.\d{3}" timestamp="[^"]+">/,
    );
    expect(testcaseNames(xml)).toEqual([
      'pass-case',
      'fail-case',
      'error &lt;&amp;&gt; &quot;case&quot;',
      'skip-case',
      'xfail-case',
      'xpass-case',
      'set checks &gt; passing',
      'set checks &gt; failing',
    ]);
    expect(xml).toContain(`<property name="dataset.hash" value="${result.datasetHash}"/>`);
    expect(xml).toContain('<property name="model" value="fake:model"/>');
    expect(xml.endsWith('</testsuites>\n')).toBe(true);
  });

  it('maps each outcome to its element and keeps the reason and the failing scores', async () => {
    const dir = await tempDir();
    await runEval(mixedEval(), { reporters: [junitFile({ dir })] });
    const xml = await onlyFile(dir);

    expect(testcase(xml, 'pass-case')).toMatch(
      /^classname="[^"]*" name="pass-case" time="\d+\.\d{3}"\/>$/,
    );

    const fail = testcase(xml, 'fail-case');
    expect(fail).toContain(
      '<failure message="0 of 1 trials passed, needs 1; equals: expected ok, got wrong &lt;b&gt; &amp; &quot;x&quot;">',
    );
    expect(fail).toContain(
      'attempt 1: fail\n  equals: value 0, expected ok, got wrong &lt;b&gt; &amp; "x"',
    );

    const error = testcase(xml, 'error &lt;&amp;&gt; &quot;case&quot;');
    expect(error).toContain('<error message="Error: boom">');
    expect(error).toContain('attempt 1: error\nError: boom');

    expect(testcase(xml, 'skip-case')).toContain('<skipped message="not ready"/>');
    expect(testcase(xml, 'xfail-case')).toContain('<skipped message="known failure: known bug"/>');

    const xpass = testcase(xml, 'xpass-case');
    expect(xpass).not.toMatch(/<failure|<error|<skipped/);
    expect(xpass).toContain(
      '<system-out>marked xfail (fixed?) but passed; remove the mark</system-out>',
    );

    expect(testcase(xml, 'set checks &gt; passing')).toMatch(
      /^classname="[^"]*" name="set checks &gt; passing"\/>$/,
    );
    expect(testcase(xml, 'set checks &gt; failing')).toContain(
      '<failure message="0/1 cases passed',
    );
    expect(testcase(xml, 'set checks &gt; failing')).toContain('value 0');
  });

  // Any other error that the task throws is a failure of the answer, with no score: the element is
  // a `failure`, and its details have the error of the task.
  it('maps an error that the task throws, and that is not about infrastructure, to a failure', async () => {
    const dir = await tempDir();
    const thrower = defineEval({
      name: 'thrower',
      dataset: { id: 'thrower', cases: [{ id: 'parse', input: 'x', expected: 'ok' }] },
      async task(): Promise<string> {
        throw new SyntaxError('Unexpected token < in JSON');
      },
      scorers: [equals],
    });
    await runEval(thrower, { reporters: [junitFile({ dir })] });
    const xml = await onlyFile(dir);

    expect(xml).toMatch(/<testsuite name="thrower" tests="1" failures="1" errors="0" skipped="0"/);
    const parse = testcase(xml, 'parse');
    expect(parse).toContain(
      '<failure message="0 of 1 trials passed, needs 1; SyntaxError: Unexpected token &lt; in JSON">',
    );
    expect(parse).toContain('attempt 1: fail\nSyntaxError: Unexpected token &lt; in JSON');
    expect(parse).not.toContain('<error');
  });

  it('drops the control character and escapes markup in every text and attribute', async () => {
    const dir = await tempDir();
    await runEval(mixedEval(), { reporters: [junitFile({ dir })] });
    const xml = await onlyFile(dir);

    expect(xml).not.toContain('\u0001');
    expect(xml).not.toContain('<b>');
    expect(xml).toContain('&lt;b&gt; &amp; &quot;x&quot;');
    expect(xml).toMatch(/classname="suite &lt;&amp;&gt; &quot;x&quot;"/);
  });

  it('writes times in seconds from the events, with three decimals', async () => {
    const dir = await tempDir();
    await runEval(mixedEval(), { reporters: [junitFile({ dir })] });
    const xml = await onlyFile(dir);

    expect(xml).toMatch(/<testcase [^>]*time="\d+\.\d{3}"/);
    // Set checks have no duration in their events, so they carry no time attribute.
    expect(testcase(xml, 'set checks &gt; passing')).not.toContain('time=');
  });

  it('keeps two concurrent runs that share one reporter in separate complete files', async () => {
    const dir = await tempDir();
    const reporter = junitFile({ dir });
    const first = defineEval({
      name: 'first',
      dataset: { id: 'first', cases: [{ id: 'one', input: 'pass', expected: 'ok' }] },
      async task() {
        return 'ok';
      },
      scorers: [equals],
    });
    const second = defineEval({
      name: 'second',
      dataset: { id: 'second', cases: [{ id: 'two', input: 'fail', expected: 'ok' }] },
      async task() {
        return 'wrong';
      },
      scorers: [equals],
    });
    const [a, b] = await Promise.all([
      runEval(first, { reporters: [reporter] }),
      runEval(second, { reporters: [reporter] }),
    ]);

    expect((await readdir(dir)).sort()).toEqual(
      [`first.${a.runId}.xml`, `second.${b.runId}.xml`].sort(),
    );
    const firstXml = await readFile(join(dir, `first.${a.runId}.xml`), 'utf8');
    const secondXml = await readFile(join(dir, `second.${b.runId}.xml`), 'utf8');
    expect(testcaseNames(firstXml)).toEqual(['one']);
    expect(firstXml).toMatch(/<testsuite name="first" tests="1" failures="0"/);
    expect(firstXml.endsWith('</testsuites>\n')).toBe(true);
    expect(testcaseNames(secondXml)).toEqual(['two']);
    expect(secondXml).toMatch(/<testsuite name="second" tests="1" failures="1"/);
    expect(secondXml.endsWith('</testsuites>\n')).toBe(true);
  });

  it('writes exactly the file that { path } names, creating its directory', async () => {
    const dir = await tempDir();
    const path = join(dir, 'nested', 'report.xml');
    const result = await runEval(mixedEval(), { reporters: [junitFile({ path })] });
    expect(result.reporterErrors).toEqual([]);
    expect(await readFile(path, 'utf8')).toContain(
      `<property name="dataset.hash" value="${result.datasetHash}"/>`,
    );
  });

  it('reports an existing { path } as a reporter error and leaves the file alone', async () => {
    const dir = await tempDir();
    const path = join(dir, 'report.xml');
    await writeFile(path, 'keep me');
    const result = await runEval(mixedEval(), { reporters: [junitFile({ path })] });
    expect(result.reporterErrors[0]?.message).toMatch(/^junitFile: .* already exists/);
    expect(await readFile(path, 'utf8')).toBe('keep me');
  });

  it('rejects an invalid option when it is created', () => {
    expect(() => junitFile({} as { dir: string })).toThrow(TypeError);
    expect(() => junitFile({ dir: '' })).toThrow(/dir must be a non-empty string/);
    expect(() => junitFile({ path: '' })).toThrow(/path must be a non-empty string/);
    expect(() => junitFile({ dir: 'a', path: 'b' } as { dir: string })).toThrow(TypeError);
  });
});
