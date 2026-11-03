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

describe('trialkit report tool calls', () => {
  it('reads tool spans in original order and renders escaped, clipped HTML per trial', async () => {
    const { runs } = await readHistory([historyDir]);
    const summary = summarizeHistory(runs);
    const trials = await readTrials(summary);
    const calls = trials.get(runs[0]?.runId ?? '')?.get('case')?.[0]?.toolCalls;
    expect(
      calls?.map(({ name, arguments: args, result, error }) => ({ name, args, result, error })),
    ).toEqual([
      { name: '<lookup|*>', args: { id: '<42|*>' }, result: longResult, error: undefined },
      { name: 'fail', args: 'bad', result: null, error: true },
    ]);
    const page = renderReport(summary, 'html', trials);
    expect(page).toContain('<dt>Tool calls</dt>');
    expect(page.indexOf('&lt;lookup|*&gt;')).toBeLessThan(page.indexOf('<code>fail</code>'));
    expect(page).toContain('&lt;lookup|*&gt;');
    expect(page).toContain('&lt;42|*&gt;');
    expect(page).not.toContain('<script>');
    expect(page).toContain('&lt;script&gt;alert');
    expect(page).toContain('<details class="clip">');
    expect(page).toContain('Show all');
    expect(page).toContain('<dt>Error</dt><dd>yes</dd>');
    expect(page).toContain('<dt>Result</dt><dd class="io"><div class="text">null</div></dd>');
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
    expect(stdout).toContain('**Tool calls** in run ');
    expect(stdout).toContain('- \\<lookup\\|\\*\\>: arguments');
    expect(stdout).toContain('\\<42\\|\\*\\>');
    expect(stdout).toContain('error yes');
    expect(stdout.indexOf('lookup')).toBeLessThan(stdout.indexOf('- fail:'));
    expect(stdout).not.toContain('<script>');
    expect(stdout).toContain('\\<script\\>');
  });

  it('keeps the exact previous HTML and Markdown for histories without spans', async () => {
    const { runs } = await readHistory([plainDir]);
    const summary = summarizeHistory(runs);
    const trials = await readTrials(summary);
    expect(trials.get(runs[0]?.runId ?? '')?.get('case')?.[0]?.toolCalls).toBeUndefined();
    expect(renderReport(summary, 'html', trials)).not.toContain('<dt>Tool calls</dt>');
    expect(renderReport(summary, 'markdown', trials)).toBe(renderReport(summary, 'markdown'));
  });
});
