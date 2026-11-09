import { join } from 'node:path';
import { defineEval, runEval } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { readHistory, readTrials, renderReport, summarizeHistory } from '../src/index.js';
import { useFixtures } from './fixtures.js';

const longResult = `${'x'.repeat(350)}<script>alert('bad')</script>`;
let historyDir: string;
let plainDir: string;

useFixtures('trialkit-tools-', async (dir) => {
  historyDir = join(dir, 'with-spans');
  plainDir = join(dir, 'without-spans');
  for (const [path, record] of [
    [historyDir, true],
    [plainDir, false],
  ] as const) {
    await runEval(
      defineEval({
        name: 'agent',
        dataset: { cases: [{ id: 'case', input: 'question' }] },
        task: (_input: string, ctx) => {
          if (record) {
            ctx.log('before <lookup>', { count: 2 });
            ctx.span({
              name: 'chat model',
              spanId: 'model',
              attributes: { 'gen_ai.operation.name': 'chat' },
              status: 'ok',
            });
            ctx.span({
              name: 'execute_tool <lookup|*>',
              spanId: 'first',
              parentSpanId: 'model',
              attributes: {
                'gen_ai.operation.name': 'execute_tool',
                'gen_ai.tool.name': '<lookup|*>',
                'gen_ai.tool.call.arguments': { id: '<42|*>' },
                'gen_ai.tool.call.result': longResult,
              },
              status: 'ok',
            });
            ctx.span({
              name: 'execute_tool fail',
              spanId: 'second',
              parentSpanId: 'model',
              attributes: {
                'gen_ai.operation.name': 'execute_tool',
                'gen_ai.tool.name': 'fail',
                'gen_ai.tool.call.arguments': 'bad',
                'error.type': 'ToolError',
              },
              status: 'error',
            });
          }
          return 'answer';
        },
        scorers: [{ name: 'answer', version: '1', score: () => ({ value: 1, pass: true }) }],
      }),
      { reporters: [jsonlFile({ dir: path })] },
    );
  }
});

describe('trialkit report traces', () => {
  it('reads the full span forest and logs, and renders escaped HTML per trial', async () => {
    const { runs } = await readHistory([historyDir]);
    const summary = summarizeHistory(runs);
    const trials = await readTrials(summary);
    const record = trials.get(runs[0]?.runId ?? '')?.get('case')?.[0];
    expect(record?.spans?.map((span) => span.spanId)).toEqual(['model', 'first', 'second']);
    expect(record?.logs?.map((log) => [log.sequence, log.message, log.data])).toEqual([
      [1, 'before <lookup>', { count: 2 }],
    ]);
    const page = renderReport(summary, 'html', trials);
    expect(page).toContain('<summary>Trace</summary>');
    expect(page).toContain('<summary>Logs</summary>');
    expect(page.indexOf('chat model')).toBeLessThan(page.indexOf('execute_tool fail'));
    expect(page).toContain('&lt;lookup|*&gt;');
    expect(page).toContain('&lt;42|*&gt;');
    expect(page).not.toContain('<script>');
    expect(page).toContain('&lt;script&gt;alert');
    expect(page).toContain('class="trace-value"');
    expect(page).toContain('error.type');
    expect(page).toContain('Not recorded');
  });

  it('loads trial details for the Markdown command and escapes recorded content', async () => {
    let stdout = '';
    let stderr = '';
    const code = await main(['report', historyDir, '--format', 'markdown'], {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    });
    expect(code).toBe(0);
    expect(stderr).toBe('');
    expect(stdout).toContain('**Trace and logs** in run ');
    expect(stdout).toContain('tool execute\\_tool');
    expect(stdout).toContain('\\<42\\|\\*\\>');
    expect(stdout).toContain('error.type');
    expect(stdout).toContain('Log #1');
    expect(stdout).not.toContain('<script>');
  });

  it('shows not-recorded evidence for histories without spans or logs', async () => {
    const { runs } = await readHistory([plainDir]);
    const summary = summarizeHistory(runs);
    const trials = await readTrials(summary);
    const record = trials.get(runs[0]?.runId ?? '')?.get('case')?.[0];
    expect(record?.spans).toBeUndefined();
    expect(record?.logs).toBeUndefined();
    expect(renderReport(summary, 'html', trials)).toContain('<p>Not recorded</p>');
    expect(renderReport(summary, 'markdown', trials)).toContain('Source JSONL for run');
    expect(renderReport(summary, 'markdown', trials)).toBe(renderReport(summary, 'markdown'));
  });
});
