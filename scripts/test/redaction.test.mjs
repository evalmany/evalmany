import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runEval } from '@evalmany/core';
import { jsonlFile, junitFile, readRuns } from '@evalmany/core/node';
import { mlflowReporter } from '@evalmany/report-mlflow';
import { otelReporter } from '@evalmany/report-otel';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { expect, it } from 'vitest';
import {
  fixtureEval,
  redactFixture,
  runOptions,
  sentinel,
} from '../../packages/core/test/redaction-fixture.ts';
import { decodeHistory } from '../../packages/report-mlflow/src/history.ts';
import { fakeMlflow } from '../../packages/report-mlflow/test/fake-mlflow.ts';

it.each([false, true])(
  'keeps private evidence out of all reporters (failed pre-start hook: %s)',
  async (failSkip) => {
    const dir = await mkdtemp(join(tmpdir(), 'evalmany-redaction-'));
    const jsonl = join(dir, 'run.jsonl');
    const junit = join(dir, 'run.xml');
    const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    try {
      const evaluation = fixtureEval();
      const result = await runEval(
        {
          ...evaluation,
          dataset: {
            ...evaluation.dataset,
            cases: [
              ...evaluation.dataset.cases,
              { id: 'planned-skip', input: { text: sentinel }, skip: sentinel },
            ],
          },
        },
        {
          ...runOptions,
          redact(record) {
            if (failSkip && record.type === 'CaseCompleted' && record.reason === sentinel)
              throw new Error(sentinel);
            return redactFixture(record);
          },
          reporters: [
            jsonlFile({ path: jsonl }),
            junitFile({ path: junit }),
            mlflowReporter({
              host: 'https://tracking.example',
              experimentId: '7',
              fetch: server.fetch,
            }),
            otelReporter({ tracer: provider.getTracer('privacy-test') }),
          ],
        },
      );
      expect(result.reporterErrors).toEqual([]);
      await provider.forceFlush();
      const history = await readFile(jsonl, 'utf8');
      const xml = await readFile(junit, 'utf8');
      const requests = JSON.stringify(server.calls);
      const spans = JSON.stringify(
        exporter
          .getFinishedSpans()
          .map(({ name, attributes, events, status }) => ({ name, attributes, events, status })),
      );
      expect(history).toContain('redacted attachment');
      expect(history).toContain('redacted output');
      expect(xml).toContain('redacted log');
      expect(xml).toContain('redacted cause stack');
      expect(requests).toContain('redacted score');
      expect(requests).toContain('redacted error');
      expect(spans).toContain('redacted attribute');
      expect(spans).toContain('redacted event data');
      expect(spans).toContain('redacted log');
      expect(spans).toContain('redacted error');
      if (failSkip) {
        expect(result.summary.error).toEqual({
          errorClass: 'misuse',
          message: '[redaction failed]',
        });
        const files = [];
        for await (const file of readRuns([jsonl])) files.push(file);
        expect(decodeHistory(files[0].runs[0].events)).toContainEqual(
          expect.objectContaining({
            type: 'CaseCompleted',
            caseId: 'planned-skip',
            outcome: 'skip',
          }),
        );
        expect(spans).toContain('[redaction failed]');
      }
      for (const output of [history, xml, requests, spans]) expect(output).not.toContain(sentinel);
    } finally {
      await provider.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
