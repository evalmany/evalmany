import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  type CheckCompleted,
  defineEval,
  rate,
  runEval,
  SCHEMA_VERSION,
  type Scorer,
  type TrialkitEvent,
  tag,
} from '../src/index.js';
import { junitFile } from '../src/node/index.js';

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
    expect(xml).toContain('<property name="label.model" value="fake:model"/>');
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
      'trial 1: fail\n  equals: value 0, expected ok, got wrong &lt;b&gt; &amp; "x"',
    );

    const error = testcase(xml, 'error &lt;&amp;&gt; &quot;case&quot;');
    expect(error).toContain('<error message="Error: boom">');
    expect(error).toContain('trial 1: error\nError: boom');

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
    expect(parse).toContain('trial 1: fail\nSyntaxError: Unexpected token &lt; in JSON');
    expect(parse).not.toContain('<error');
  });

  // XML parsers turn a tab, a line break and a carriage return in an attribute into a space, so
  // the file writes them as character references. The text of an element keeps a line break.
  it('escapes the quote, the tab, the line break and the carriage return of an attribute, and the carriage return of a text', async () => {
    const dir = await tempDir();
    const reporter = junitFile({ dir });
    for (const item of [
      runStarted(),
      event({
        type: 'TrialCompleted',
        caseId: "it's\ta\nb\rc",
        trial: 1,
        outcome: 'fail',
        durationMs: 1,
        scores: [{ name: 's', version: '1', value: 0, pass: false, reason: 'x\ry\nz' }],
      }),
      event({
        type: 'CaseCompleted',
        caseId: "it's\ta\nb\rc",
        outcome: 'fail',
        reason: 'a\tb',
        passes: 0,
        failures: 1,
        errors: 0,
      }),
      runCompleted(1),
    ]) {
      await reporter.onEvent(item);
    }
    const xml = await onlyFile(dir);

    expect(xml).toContain('name="it&apos;s&#9;a&#10;b&#13;c"');
    expect(xml).toContain('message="a&#9;b"');
    // Line breaks stay in the text, and the carriage return is a reference.
    expect(xml).toContain('s: value 0, x&#13;y\nz');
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

/** An event of the run `r1`. The reporter reads the fields that its output uses. */
function event(fields: Record<string, unknown>, runId = 'r1'): TrialkitEvent {
  return {
    schemaVersion: SCHEMA_VERSION,
    runId,
    time: '2026-10-31T12:00:00.000Z',
    ...fields,
  } as TrialkitEvent;
}

const runStarted = (runId = 'r1') =>
  event(
    {
      type: 'RunStarted',
      evalName: 'times',
      dataset: { id: 'd', hash: 'sha256:0', size: 2 },
      library: { name: '@trialkit/core', version: '0.0.0' },
      policy: { trials: 2, verdict: 'all', earlyStop: false, errorRetries: 0 },
      labels: {},
    },
    runId,
  );

const trialCompleted = (caseId: string, trial: number, durationMs: number, runId = 'r1') =>
  event({ type: 'TrialCompleted', caseId, trial, outcome: 'pass', durationMs, scores: [] }, runId);

const caseCompleted = (caseId: string, outcome = 'pass') =>
  event({ type: 'CaseCompleted', caseId, outcome, passes: 1, failures: 0, errors: 0 });

const runCompleted = (durationMs: number, runId = 'r1') =>
  event(
    {
      type: 'RunCompleted',
      summary: {
        cases: { pass: 0, fail: 0, error: 0, skip: 0, xfail: 0, xpass: 0 },
        checks: { pass: 0, fail: 0, error: 0, skip: 0 },
        ok: true,
        durationMs,
      },
    },
    runId,
  );

describe('junitFile: the events of a run', () => {
  it('does not create an invalid empty XML file if the run never completes', async () => {
    const dir = await tempDir();
    const reporter = junitFile({ dir });
    await reporter.onEvent(runStarted());
    await reporter.onEvent(caseCompleted('one'));
    expect(await readdir(dir)).toEqual([]);
  });

  it('creates no file when the XML cannot be built, so that the next run can use the path', async () => {
    const dir = await tempDir();
    const path = join(dir, 'report.xml');
    const reporter = junitFile({ path });
    // Core never sends such an event: with no labels object, the XML cannot be built.
    const broken = { ...runStarted('broken'), labels: undefined } as unknown as TrialkitEvent;
    await reporter.onEvent(broken);

    await expect(reporter.onEvent(runCompleted(5, 'broken'))).rejects.toThrow(TypeError);

    expect(await readdir(dir)).toEqual([]);
    for (const item of [runStarted('fine'), runCompleted(5, 'fine')]) {
      await reporter.onEvent(item);
    }
    expect(await readFile(path, 'utf8')).toContain('<testsuites>');
  });

  it('marks a stopped run as a failure and records its run facts', async () => {
    const dir = await tempDir();
    const reporter = junitFile({ dir });
    await reporter.onEvent(
      event({
        type: 'RunStarted',
        evalName: 'limited',
        dataset: { id: 'd', hash: 'sha256:0', size: 1 },
        library: { name: '@trialkit/core', version: '0.0.0' },
        policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
        labels: {},
        configHash: 'sha256:abc',
      }),
    );
    await reporter.onEvent(caseCompleted('one', 'skip'));
    await reporter.onEvent(
      event({
        type: 'RunCompleted',
        summary: {
          cases: { pass: 0, fail: 0, error: 0, skip: 1, xfail: 0, xpass: 0 },
          checks: { pass: 0, fail: 0, error: 0, skip: 0 },
          ok: false,
          stoppedBy: 'tokenBudget',
          durationMs: 1,
        },
      }),
    );
    const xml = await onlyFile(dir);
    expect(xml).toMatch(/<testsuite [^>]*failures="1"/);
    expect(xml).toContain('<property name="trialkit.ok" value="false"/>');
    expect(xml).toContain('<property name="trialkit.stopped_by" value="tokenBudget"/>');
    expect(xml).toContain('<property name="trialkit.run_id" value="r1"/>');
    expect(xml).toContain('<property name="trialkit.config_hash" value="sha256:abc"/>');
    expect(testcase(xml, 'run')).toContain('<failure');
  });

  it('gives the run verdict a distinct identity when a case is named run', async () => {
    const dir = await tempDir();
    const reporter = junitFile({ dir });
    await reporter.onEvent(runStarted());
    await reporter.onEvent(caseCompleted('run'));
    const completed = runCompleted(1);
    if (completed.type !== 'RunCompleted') throw new Error('completion missing');
    await reporter.onEvent({
      ...completed,
      summary: { ...completed.summary, ok: false, stoppedBy: 'tokenBudget' },
    });
    const xml = await onlyFile(dir);
    const classes = [...xml.matchAll(/<testcase classname="([^"]*)" name="run"/g)].map(
      (match) => match[1],
    );
    expect(classes).toHaveLength(2);
    expect(new Set(classes).size).toBe(2);
  });

  it('keeps labels separate from reporter-owned properties', async () => {
    const dir = await tempDir();
    const reporter = junitFile({ dir });
    const started = runStarted();
    if (started.type !== 'RunStarted') throw new Error('start missing');
    await reporter.onEvent({
      ...started,
      labels: {
        'trialkit.ok': 'label-ok',
        'trialkit.run_id': 'label-id',
        'dataset.hash': 'label-dataset',
        'label.trialkit.ok': 'nested-label',
      },
    });
    await reporter.onEvent(runCompleted(1));
    const xml = await onlyFile(dir);
    const names = [...xml.matchAll(/<property name="([^"]*)"/g)].map((match) => match[1]);
    expect(new Set(names).size).toBe(names.length);
    expect(xml).toContain('<property name="trialkit.ok" value="true"/>');
    expect(xml).toContain('<property name="label.trialkit.ok" value="label-ok"/>');
    expect(xml).toContain('<property name="label.trialkit.run_id" value="label-id"/>');
    expect(xml).toContain('<property name="label.dataset.hash" value="label-dataset"/>');
    expect(xml).toContain('<property name="label.label.trialkit.ok" value="nested-label"/>');
  });

  it.each([
    ['pass', undefined],
    ['fail', 'failure'],
    ['error', 'error'],
    ['skip', 'skipped'],
  ] as const)('maps a %s set check to the right XML element', async (outcome, element) => {
    const dir = await tempDir();
    const reporter = junitFile({ dir });
    for (const item of [
      runStarted(),
      event({ type: 'CheckCompleted', name: 'check', outcome }),
      runCompleted(1),
    ]) {
      await reporter.onEvent(item);
    }
    const xml = testcase(await onlyFile(dir), 'set checks &gt; check');
    if (element) expect(xml).toContain(`<${element}`);
    else expect(xml).not.toMatch(/<failure|<error|<skipped/);
  });

  // The README says: `time` is the sum of the trial durations of a case, in seconds with three
  // decimals, and the suite has the time of the run summary. A set check has no time.
  it('writes the time of a case as the sum of its trial durations, and the time of the suite from the summary', async () => {
    const dir = await tempDir();
    const reporter = junitFile({ dir });
    for (const item of [
      runStarted(),
      trialCompleted('sum', 1, 1000),
      trialCompleted('sum', 2, 500),
      caseCompleted('sum'),
      trialCompleted('millisecond', 1, 1),
      caseCompleted('millisecond'),
      trialCompleted('long', 1, 61_500),
      caseCompleted('long'),
      caseCompleted('none', 'skip'),
      runCompleted(62_500),
    ]) {
      await reporter.onEvent(item);
    }
    const xml = await onlyFile(dir);
    expect(testcase(xml, 'sum')).toContain(' time="1.500"');
    expect(testcase(xml, 'millisecond')).toContain(' time="0.001"');
    expect(testcase(xml, 'long')).toContain(' time="61.500"');
    // A case that ran no trial took no time.
    expect(testcase(xml, 'none')).toContain(' time="0.000"');
    expect(xml).toMatch(/<testsuite [^>]*time="62\.500"/);
  });

  it('ignores the events of a run that did not start, and the events that come after RunCompleted', async () => {
    const dir = await tempDir();
    const reporter = junitFile({ dir });
    await reporter.onEvent(trialCompleted('a', 1, 5, 'ghost'));
    await reporter.onEvent(caseCompleted('a'));
    expect(await readdir(dir).catch(() => [])).toEqual([]);

    for (const item of [runStarted(), caseCompleted('a'), runCompleted(5)]) {
      await reporter.onEvent(item);
    }
    // The run has ended: a late event does nothing, and no second file appears.
    await reporter.onEvent(trialCompleted('b', 1, 5));
    await reporter.onEvent(caseCompleted('b'));
    await reporter.onEvent(runCompleted(9));
    expect(await readdir(dir)).toHaveLength(1);
    expect(testcaseNames(await onlyFile(dir))).toEqual(['a']);
  });
});

describe('junitFile: characters that XML 1.0 forbids', () => {
  const writer = defineEval({
    name: 'characters',
    dataset: { id: 'characters', cases: [{ id: 'one', input: 'x', expected: 'ok' }] },
    // A lone surrogate on each side, a whole pair, and the two non-characters U+FFFE and U+FFFF.
    async task() {
      return 'high \ud83d low \ude00 pair 😀 marks \ufffe\uffff end';
    },
    scorers: [equals],
  });

  it('drops lone surrogates and the non-characters, keeps a whole pair, and writes a well-formed text', async () => {
    const dir = await tempDir();
    await runEval(writer, { reporters: [junitFile({ dir })] });
    const xml = await onlyFile(dir);

    expect(xml.isWellFormed()).toBe(true);
    expect(xml).not.toMatch(/[\ufffe\uffff]/);
    // In the text of the element, and in the attribute `message`.
    expect(xml).toContain('got high  low  pair 😀 marks  end');
    expect(xml.match(/got high {2}low {2}pair 😀 marks {2}end/g)).toHaveLength(2);
  });
});

it('writes bounded, escaped logs to system-out for passing, failing and skipped cases', async () => {
  const dir = await tempDir();
  await runEval(
    defineEval({
      name: 'logs',
      dataset: {
        cases: [
          { id: 'pass', input: 'ok' },
          { id: 'fail', input: 'wrong' },
          { id: 'skip', input: 'skip' },
        ],
      },
      task(input, ctx) {
        ctx.log('<secret & text>', { value: 'x'.repeat(1000) });
        if (input === 'skip') ctx.skip('not ready');
        return input;
      },
      scorers: [
        {
          name: 'exact',
          version: '1',
          score: ({ output }) => ({ value: Number(output === 'ok'), pass: output === 'ok' }),
        },
      ],
    }),
    { reporters: [junitFile({ dir })] },
  );
  const xml = await onlyFile(dir);
  for (const id of ['pass', 'fail', 'skip']) {
    const result = testcase(xml, id);
    expect(result).toContain('<system-out>');
    expect(result).toContain('&lt;secret &amp; text&gt;');
    expect(result).not.toContain('x'.repeat(500));
  }
  expect(testcase(xml, 'skip')).toContain('<skipped');
});

it('releases raw case and check payloads before run completion', async () => {
  const events = (
    await readFile(
      new URL('../../../spec/fixtures/junit/logs.events.jsonl', import.meta.url),
      'utf8',
    )
  )
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as TrialkitEvent);
  const dir = await tempDir();
  const reporter = junitFile({ dir });
  const started = events[0];
  if (started?.type !== 'RunStarted') throw new Error('expected fixture run');
  const source = events[3];
  if (source?.type !== 'AttachmentAdded') throw new Error('expected fixture log');
  const raw = Array.from({ length: 30 }, (_, index) => ({
    ...source,
    value: { sequence: index + 1, offsetMs: 2, message: `payload <&> ${'x'.repeat(8000)}` },
  }));
  // Observe the private run and log maps without exposing reporter state as public API.
  let logMap: Map<unknown, unknown> | undefined;
  let runState: unknown;
  const set = Map.prototype.set;
  const capture = vi.spyOn(Map.prototype, 'set').mockImplementation(function (
    this: Map<unknown, unknown>,
    key: unknown,
    value: unknown,
  ) {
    if (key === started.runId) runState = value;
    if (key === 'pass' && value instanceof Map) logMap = this;
    return set.call(this, key, value);
  });
  try {
    for (const item of events.slice(0, 3)) await reporter.onEvent(item);
    for (const item of raw) await reporter.onEvent(item);
  } finally {
    capture.mockRestore();
  }
  expect(logMap?.has('pass')).toBe(true);
  for (const item of events.slice(4, 7)) await reporter.onEvent(item);
  expect(logMap?.has('pass')).toBe(false);
  // A completed case owns a bounded text excerpt, not mutable source log payloads.
  for (const item of raw) item.value.message = 'mutated after case completion';
  const check: CheckCompleted = {
    schemaVersion: started.schemaVersion,
    runId: started.runId,
    time: source.time,
    type: 'CheckCompleted',
    name: 'bounded',
    outcome: 'fail',
    reason: 'kept check',
    value: 0,
    data: { payload: 'check payload '.repeat(8000) },
  };
  await reporter.onEvent(check);
  if (typeof runState !== 'object' || runState === null || !('checks' in runState)) {
    throw new Error('expected retained JUnit check state');
  }
  expect(runState.checks).toEqual([
    {
      name: 'set checks > bounded',
      setCheck: true,
      kind: 'failure',
      message: 'kept check',
      body: 'value 0',
    },
  ]);
  check.name = 'mutated check';
  check.value = 1;
  check.reason = 'mutated reason';
  for (const item of events.slice(7)) await reporter.onEvent(item);
  const xml = await onlyFile(dir);
  const first = testcase(xml, 'pass');
  expect(first).toContain('payload &lt;&amp;&gt;');
  expect(first).toContain('17 log(s) omitted; see source JSONL');
  expect(first).toContain('trial 1: #13');
  expect(first).not.toContain('trial 1: #14');
  expect(first).not.toContain('mutated after case completion');
  expect(first).not.toContain('x'.repeat(1000));
  expect(testcaseNames(xml)).toEqual(['pass', 'fail', 'skip', 'many', 'set checks &gt; bounded']);
  expect(testcase(xml, 'set checks &gt; bounded')).toContain(
    '<failure message="kept check">value 0</failure>',
  );
  expect(xml).not.toContain('check payload');
});
