import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineEval, runEval, type Span } from '@trialkit/core';
import * as coreNode from '@trialkit/core/node';
import { jsonlFile } from '@trialkit/core/node';
import { describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import { readHistory, readTrials, renderReport, summarizeHistory } from '../src/index.js';
import { markdownTraceBudget, traceBudget, traceHtml, traceMarkdown } from '../src/trace.js';
import { useFixtures } from './fixtures.js';

let path: string;
useFixtures('trialkit-trace-', async (dir) => {
  path = join(dir, 'history.jsonl');
  await runEval(
    defineEval({
      name: 'trace',
      dataset: {
        cases: [
          { id: 'bad-graph', input: 1 },
          { id: 'interrupted', input: 2 },
        ],
      },
      task(input, ctx) {
        ctx.log(`log ${input}`);
        if (input === 2) ctx.skip('stop');
        ctx.span({ name: 'child', spanId: 'one', attributes: {}, status: 'ok' });
        return input;
      },
      scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
    }),
    { reporters: [jsonlFile({ path })] },
  );
  const events = (await readFile(path, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const completed = events.find((event) => event.type === 'TrialCompleted');
  completed.spans[0].parentSpanId = 'missing';
  const log = events.find(
    (event) => event.type === 'Attachment' && event.name === 'trialkit.log.v1',
  );
  const index = events.indexOf(log);
  events.splice(index + 1, 0, { ...log, value: { ...log.value, sequence: 0 } }, log);
  const interrupted = events.findIndex(
    (event) => event.type === 'CaseCompleted' && event.caseId === 'interrupted',
  );
  await writeFile(
    path,
    `${events
      .slice(0, interrupted)
      .map((event) => JSON.stringify(event))
      .join('\n')}\n`,
  );
});

describe('trace evidence', () => {
  it('reads interleaved TypeScript and Python trace records', async () => {
    const fixture = fileURLToPath(
      new URL('../../../spec/fixtures/trace-mixed.jsonl', import.meta.url),
    );
    const history = await readHistory([fixture]);
    expect(history.warnings).toEqual([]);
    const summary = summarizeHistory(history.runs, { by: ['language'] });
    const trials = await readTrials(summary);
    expect(trials.get('ts-trace')?.get('case')?.[0]?.logs?.[0]?.message).toBe('TypeScript ☃');
    expect(trials.get('py-trace')?.get('case')?.[0]?.logs?.[0]?.message).toBe('Python ☃');
    expect(trials.get('ts-trace')?.get('case')?.[0]?.spans?.[0]?.name).toBe('tool');
    expect(trials.get('py-trace')?.get('case')?.[0]?.spans?.[0]?.name).toBe('model');
  });

  it('bounds the entire Markdown report, including an oversized summary', async () => {
    const history = await readHistory([path]);
    const run = history.runs[0];
    if (!run) throw new Error('missing run');
    run.evalName = '<'.repeat(100_000);
    const markdown = renderReport(summarizeHistory(history.runs), 'markdown');
    expect(new TextEncoder().encode(markdown).byteLength).toBeLessThanOrEqual(64 * 1024);
    expect(markdown).toContain('| Series |');
    expect(markdown).toContain('Part of the eval name omitted; see source JSONL.');
  });

  it('warns and omits invalid graphs and logs, and preserves logs before interruption', async () => {
    const history = await readHistory([path]);
    expect(history.warnings.join('\n')).toContain('invalid spans');
    expect(history.warnings.join('\n')).toContain('spans omitted');
    const summary = summarizeHistory(history.runs);
    const warnings: string[] = [];
    const trials = await readTrials(summary, (warning) => warnings.push(warning));
    expect(warnings.join('\n')).toContain('2 malformed or over-limit');
    const run = history.runs[0];
    const cases = trials.get(run?.runId ?? '');
    expect(cases?.get('bad-graph')?.[0]?.spans).toBeUndefined();
    expect(cases?.get('bad-graph')?.[0]?.logs).toHaveLength(1);
    expect(cases?.get('interrupted')?.[0]).toMatchObject({
      trial: 1,
      logs: [{ message: 'log 2' }],
    });
    expect(cases?.get('interrupted')?.[0]?.outcome).toBeUndefined();
    const page = renderReport(summary, 'html', trials);
    expect(page).toContain('No trial completion recorded');
    expect(page).toContain('log 2');
    expect(renderReport(summary, 'markdown', trials)).toContain('No trial completion recorded');
  });

  it('keeps summary reads attachment-free and validates only selected run logs', async () => {
    const fixture = fileURLToPath(
      new URL('../../../spec/fixtures/trace-mixed.jsonl', import.meta.url),
    );
    const readRuns = coreNode.readRuns;
    const scans: { runId: string; attachments: number }[][] = [];
    const problems: string[][] = [];
    const spy = vi.spyOn(coreNode, 'readRuns').mockImplementation((paths, options) => {
      const seen: { runId: string; attachments: number }[] = [];
      const issues: string[] = [];
      problems.push(issues);
      scans.push(seen);
      return (async function* () {
        for await (const file of readRuns(paths, options)) {
          seen.push(
            ...file.runs.map((run) => ({ runId: run.runId, attachments: run.attachments.length })),
          );
          issues.push(...file.problems.map((problem) => problem.reason));
          yield file;
        }
      })();
    });
    try {
      const history = await readHistory([fixture]);
      expect(spy.mock.calls[0]?.[1]?.attachments).toBeUndefined();
      expect(scans[0]?.every((run) => run.attachments === 0)).toBe(true);
      const summary = summarizeHistory(history.runs.filter((run) => run.runId === 'ts-trace'));
      const warnings: string[] = [];
      await readTrials(summary, (warning) => warnings.push(warning));
      expect(problems[1]).toEqual([]);
      expect(scans[1]).toEqual([{ runId: 'ts-trace', attachments: 1 }]);
      expect(warnings).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('reads a JSON report only once without loading attachments', async () => {
    const fixture = fileURLToPath(
      new URL('../../../spec/fixtures/trace-mixed.jsonl', import.meta.url),
    );
    const spy = vi.spyOn(coreNode, 'readRuns');
    let stdout = '';
    let stderr = '';
    try {
      const code = await main(['report', fixture, '--format', 'json'], {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stderr += text;
        },
      });
      expect(code).toBe(0);
      expect(stderr).toBe('');
      expect(JSON.parse(stdout).evals).toHaveLength(1);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]?.[1]?.attachments).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('warns on missing initial and intermediate log sequence numbers', async () => {
    const source = fileURLToPath(
      new URL('../../../spec/fixtures/trace-mixed.jsonl', import.meta.url),
    );
    const events = (await readFile(source, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const first = events.find((event) => event.type === 'Attachment' && event.runId === 'ts-trace');
    const second = events.find(
      (event) => event.type === 'Attachment' && event.runId === 'py-trace',
    );
    first.value.sequence = 2;
    const at = events.indexOf(second);
    events.splice(at + 1, 0, {
      ...second,
      value: { ...second.value, sequence: 3, message: 'three' },
    });
    const excluded = events.find(
      (event) => event.type === 'RunStarted' && event.runId === 'py-trace',
    );
    excluded.evalName = 'excluded';
    const file = join(path, '..', 'gaps.jsonl');
    await writeFile(file, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
    const history = await readHistory([file]);
    const warnings: string[] = [];
    const trials = await readTrials(summarizeHistory(history.runs), (warning) =>
      warnings.push(warning),
    );
    expect(warnings).toHaveLength(2);
    expect(warnings.join('\n')).toContain('ts-trace');
    expect(warnings.join('\n')).toContain('py-trace');
    expect(warnings.every((warning) => warning.includes('sequence'))).toBe(true);
    expect(
      trials
        .get('ts-trace')
        ?.get('case')?.[0]
        ?.logs?.map((log) => log.sequence),
    ).toEqual([2]);
    expect(
      trials
        .get('py-trace')
        ?.get('case')?.[0]
        ?.logs?.map((log) => log.sequence),
    ).toEqual([1, 3]);
    let stderr = '';
    const code = await main(['report', file, '--eval', 'trace-mixed', '--format', 'markdown'], {
      stdout: () => {},
      stderr: (text) => {
        stderr += text;
      },
    });
    expect(code).toBe(0);
    expect(stderr).toContain('ts-trace');
    expect(stderr).not.toContain('py-trace');
  });

  it('reads an offline span cycle and timed and untimed forest in both formats', async () => {
    const source = fileURLToPath(
      new URL('../../../spec/fixtures/trace-mixed.jsonl', import.meta.url),
    );
    const events = (await readFile(source, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const completed = events.filter((event) => event.type === 'TrialCompleted');
    completed[0].spans = [
      { name: 'cycle one', spanId: 'a', parentSpanId: 'b', attributes: {}, status: 'ok' },
      { name: 'cycle two', spanId: 'b', parentSpanId: 'a', attributes: {}, status: 'ok' },
    ];
    completed[1].spans = [
      { name: 'root first', spanId: 'r1', attributes: {}, status: 'ok', start: 2, end: 7 },
      { name: 'child first', spanId: 'c1', parentSpanId: 'r1', attributes: {}, status: 'ok' },
      {
        name: 'child second',
        spanId: 'c2',
        parentSpanId: 'r1',
        attributes: {},
        status: 'ok',
        start: 3,
      },
      { name: 'root second', spanId: 'r2', attributes: {}, status: 'ok', end: 12 },
    ];
    completed[1].spans.push(
      ...Array.from({ length: 70 }, (_, index) => ({
        name: `extra ${index}`,
        spanId: `extra-${index}`,
        attributes: { detail: 'x'.repeat(4000) },
        status: 'ok',
      })),
    );
    const file = join(path, '..', 'forest.jsonl');
    await writeFile(file, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
    const history = await readHistory([file]);
    expect(history.warnings.join('\n')).toContain('invalid spans');
    const summary = summarizeHistory(history.runs, { by: ['language'] });
    const trials = await readTrials(summary);
    expect(trials.get('ts-trace')?.get('case')?.[0]?.spans).toBeUndefined();
    for (const evalSummary of summary.evals) {
      for (const series of evalSummary.series) {
        for (const run of series.runs) run.file = join('records', 'unsafe<&>.jsonl');
      }
    }
    expect(renderReport(summary, 'markdown')).toContain('records/unsafe\\<\\&\\>.jsonl');
    for (const format of ['html', 'markdown'] as const) {
      const report = renderReport(summary, format, trials);
      expect(report).not.toContain('cycle one');
      expect(report.indexOf('root first')).toBeLessThan(report.indexOf('child first'));
      expect(report.indexOf('child first')).toBeLessThan(report.indexOf('child second'));
      expect(report.indexOf('child second')).toBeLessThan(report.indexOf('root second'));
      expect(report).toContain('start +2 ms; end +7 ms; duration 5 ms');
      expect(report).toContain('Times not recorded');
      expect(report).toContain('start +3 ms');
      expect(report).toContain('end +12 ms');
      expect(report).toContain('span(s) omitted; see source JSONL');
      expect(report).toContain(
        format === 'html' ? 'unsafe&lt;&amp;&gt;.jsonl' : 'unsafe\\<\\&\\>.jsonl',
      );
    }
  });

  it('preserves forest order, escapes attacks, clips values and counts omissions', () => {
    const spans: Span[] = Array.from({ length: 30 }, (_, i) => ({
      name: i === 0 ? '<script>bad</script>' : `step ${i}`,
      spanId: `s${i}`,
      ...(i > 0 && { parentSpanId: `s${i - 1}` }),
      attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.input.messages': '&'.repeat(10000) },
      status: i === 1 ? 'error' : 'ok',
    }));
    const trial = {
      trial: 1,
      outcome: 'fail' as const,
      scores: [],
      spans,
      logs: Array.from({ length: 25 }, (_, i) => ({
        sequence: i + 1,
        offsetMs: i,
        message: '<img src=x>',
      })),
    };
    const page = traceHtml(trial, traceBudget()).text;
    expect(page).not.toContain('<script>');
    expect(page).not.toContain('<img');
    expect(page).toContain('&lt;script&gt;');
    expect(page).toContain('characters omitted; see source JSONL');
    expect(page).toContain('margin-left:240px');
    expect(new TextEncoder().encode(page).byteLength).toBeLessThanOrEqual(256 * 1024);
    const markdown = traceMarkdown(trial, markdownTraceBudget()).join('\n');
    expect(markdown).toContain('10 span(s) omitted');
    expect(markdown).toContain('5 log(s) omitted');
    expect(markdown).not.toContain('<script>');
  });

  it('bounds escaped evidence across a report and reserves omission notices', () => {
    const span: Span = {
      name: 'many',
      spanId: 's',
      attributes: { 'gen_ai.input.messages': '<&'.repeat(4000), 'gen_ai.operation.name': 'chat' },
      status: 'ok',
    };
    const trial = { trial: 1, scores: [], spans: [span] };
    const htmlBudget = traceBudget();
    let htmlBytes = 0;
    for (let i = 0; i < 2500; i++)
      htmlBytes += new TextEncoder().encode(traceHtml(trial, htmlBudget).text).byteLength;
    expect(htmlBytes).toBeLessThanOrEqual(10 * 1024 * 1024);
    expect(htmlBudget.omittedSpans).toBeGreaterThan(0);
    const markdownBudget = markdownTraceBudget();
    let markdownBytes = 0;
    for (let i = 0; i < 500; i++)
      markdownBytes += new TextEncoder().encode(
        traceMarkdown(trial, markdownBudget).join('\n'),
      ).byteLength;
    expect(markdownBytes).toBeLessThanOrEqual(64 * 1024);
    expect(markdownBudget.omittedSpans).toBeGreaterThan(0);
  });
});
