import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import type { Scorer } from '@trialkit/core';
import { type ReadRun, readRuns } from '@trialkit/core/node';
import { expect, it, vi } from 'vitest';
import { calibrate, exportLabels } from '../src/index.js';

const fixture = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/calibration-label-file.json', import.meta.url),
    'utf8',
  ),
) as {
  rows: { id: string; caseId: string }[];
  refusals: { suffix: string; message: string }[];
};
const path = fileURLToPath(
  new URL('../../../spec/fixtures/calibration-label-run.jsonl', import.meta.url),
);

async function history(attachments: string[] = ['run']): Promise<ReadRun> {
  for await (const { runs } of readRuns([path], { attachments })) {
    if (runs[0]) return runs[0];
  }
  throw new Error('Expected one recorded run');
}

it('exports selected redacted trials with stable IDs, and reports the cap', async () => {
  const run = await history();
  const batch = exportLabels(run);
  expect(batch).toMatchObject({ rows: 6, omitted: 0, skipped: 2 });
  expect(
    batch.jsonl
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line)),
  ).toEqual(fixture.rows);
  expect(exportLabels(run, { limit: 2 })).toEqual({
    jsonl: `${batch.jsonl.split('\n').slice(0, 2).join('\n')}\n`,
    rows: 2,
    omitted: 4,
    skipped: 2,
  });
  expect(exportLabels(await history([]))).toEqual({ jsonl: '', rows: 0, omitted: 0, skipped: 0 });
  const far = {
    ...run,
    attachments: run.attachments.filter((event) => event['caseId'] === 'not-close'),
  };
  expect(exportLabels(far)).toEqual({ jsonl: '', rows: 0, omitted: 0, skipped: 0 });
  for (const limit of [0, 1001, 1.5, NaN, Infinity]) {
    expect(() => exportLabels(run, { limit })).toThrow(
      /limit must be a whole number from 1 to 1000/,
    );
  }
});

it('exports the first 100 eligible trials by default, in trial order', async () => {
  const run = await history();
  const completion = run.events.find(
    (event) => event.type === 'TrialCompleted' && event['caseId'] === 'close',
  );
  const attachment = run.attachments.find((event) => event['caseId'] === 'close');
  if (!(completion && attachment)) throw new Error('Expected a near-threshold trial');
  const trials = Array.from({ length: 101 }, (_, index) => 101 - index);
  const { jsonl, rows, omitted } = exportLabels({
    ...run,
    events: [run.events[0], ...trials.map((trial) => ({ ...completion, trial }))],
    attachments: trials.map((trial) => ({ ...attachment, trial })),
  });
  expect({ rows, omitted }).toEqual({ rows: 100, omitted: 1 });
  expect(
    jsonl
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line).trial),
  ).toEqual(trials.reverse().slice(0, 100));
});

it('calibrates distinct trials of a case from the run, not the edited evidence', async () => {
  const run = await history();
  const edited = exportLabels(run)
    .jsonl.split('\n')
    .filter(Boolean)
    .slice(2, 4)
    .map((line, i) => ({
      ...JSON.parse(line),
      input: 'edited',
      output: 'edited',
      label: i === 1,
    }));
  const judge: Scorer<unknown, unknown> = {
    name: 'review',
    version: '1',
    score({ evalCase, output, ctx }) {
      expect(evalCase.input).toBe('[redacted]');
      if (output === 'first') {
        expect(ctx.spans).toEqual([
          { name: 'tool', spanId: 'lookup', status: 'ok', attributes: { query: '[redacted]' } },
        ]);
      } else {
        expect(output).toBe('second');
        expect(ctx.spans).toEqual([]);
      }
      return output === 'first' ? { pass: false, value: 0 } : { pass: true, value: 1 };
    },
  };
  const report = await calibrate(judge, {
    run,
    jsonl: edited.map((row) => JSON.stringify(row)).join('\r\n'),
  });
  expect(report.errors).toEqual([]);
  expect(report.agreement).toBe(1);
  expect(report.results.map(({ caseId }) => caseId)).toEqual(
    fixture.rows.slice(2, 4).map(({ id }) => id),
  );
});

it('admits an allowed class that did not appear in the run', async () => {
  const run = await history();
  const first = exportLabels(run, { limit: 1 }).jsonl;
  const edited = JSON.stringify({ ...JSON.parse(first), label: 'C' });
  const judge = {
    name: 'review',
    version: '1',
    score: () => ({ pass: true, value: 1, data: { label: 'C' } }),
  };
  expect((await calibrate(judge, { run, jsonl: edited, labels: ['A', 'B', 'C'] })).agreement).toBe(
    1,
  );
  await expect(calibrate(judge, { run, jsonl: edited, labels: ['A', 'B'] })).rejects.toThrow(
    /row 1: label/,
  );
});

it('validates every physical row before calling the judge', async () => {
  const run = await history();
  const score = vi.fn(() => ({ pass: true, value: 1 }));
  const judge = { name: 'review', version: '1', score };
  const first = JSON.stringify({ id: fixture.rows[2]?.id, label: true });
  for (const { suffix, message } of fixture.refusals) {
    await expect(calibrate(judge, { run, jsonl: `${first}\n\t\n${suffix}\n` })).rejects.toThrow(
      message,
    );
  }
  await expect(calibrate(judge, { run, jsonl: '\t\r\n' })).rejects.toThrow(/no label rows/);
  expect(score).not.toHaveBeenCalled();
});

it('includes the lower margin when floating-point subtraction rounds it up', async () => {
  const run = await history();
  const attachments = run.attachments.filter((event) => event['caseId'] === 'rounding');
  expect(JSON.parse(exportLabels({ ...run, attachments }).jsonl)).toEqual(fixture.rows[4]);
});

it('gives a mutating judge fresh output on every repeat without changing the run', async () => {
  const run = await history();
  const before = JSON.stringify(run);
  const jsonl = JSON.stringify({ id: fixture.rows[1]?.id, label: true });
  const score: Scorer<unknown, { answer: { text: string } }>['score'] = ({ output }) => {
    const pass = output.answer.text === 'visible\u2028text';
    output.answer.text = 'changed by the judge';
    return { value: Number(pass), pass };
  };
  const report = await calibrate(
    { name: 'review', version: '1', score },
    { run, jsonl },
    { repeats: 2 },
  );
  expect(report.agreement).toBe(1);
  expect(report.stability?.unstable).toEqual([]);
  expect(JSON.stringify(run)).toBe(before);
});

it('detaches cross-realm input and output before repeated calibration', async () => {
  type Nodes = { value: number }[];
  const recorded = await history();
  const evidence = runInNewContext(
    '({ input: [{ value: 0 }], output: { nodes: [{ value: 0 }] } })',
  ) as {
    input: Nodes;
    output: { nodes: Nodes };
  };
  const run = {
    ...recorded,
    attachments: recorded.attachments.map((event) =>
      event['caseId'] === 'close' ? { ...event, value: evidence } : event,
    ),
  };
  const jsonl = JSON.stringify({ id: fixture.rows[1]?.id, label: true });
  const score: Scorer<Nodes, { nodes: Nodes }>['score'] = ({ evalCase, output }) => {
    const [inputNode] = evalCase.input;
    const [outputNode] = output.nodes;
    if (!(inputNode && outputNode)) throw new Error('Expected both nodes');
    const pass = inputNode.value === 0 && outputNode.value === 0;
    inputNode.value += 1;
    outputNode.value += 1;
    return { value: Number(pass), pass };
  };
  const report = await calibrate(
    { name: 'review', version: '1', score },
    { run, jsonl },
    { repeats: 2 },
  );
  expect(report.stability?.stable).toBe(1);
  expect(evidence).toEqual({ input: [{ value: 0 }], output: { nodes: [{ value: 0 }] } });
});

it.each(['test', undefined])(
  'refuses %s provenance instead of pairing a score to unrelated output',
  async (form) => {
    const recorded = await history();
    const run: ReadRun = {
      ...recorded,
      events: [{ ...recorded.events[0], form }, ...recorded.events.slice(1)],
      attachments: recorded.attachments.filter((event) => event['caseId'] === 'close'),
    };
    const fix =
      /test-form body may score a value other than the recorded output; pass LabeledOutput rows to calibrate directly/u;
    expect(() => exportLabels(run)).toThrow(fix);
    const score = vi.fn(() => ({ value: 1, pass: true }));
    const jsonl = JSON.stringify({ id: fixture.rows[1]?.id, label: true });
    await expect(
      calibrate({ name: 'review', version: '1', score }, { run, jsonl }),
    ).rejects.toThrow(fix);
    expect(score).not.toHaveBeenCalled();
  },
);
