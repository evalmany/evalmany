import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createSuite, createTestSuite, createTrialHooks } from '../src/adapter.js';
import { isMisuse } from '../src/errors.js';
import {
  casesFromRows,
  consoleReporter,
  fromFunction,
  fromStream,
  mean,
  rate,
  tag,
} from '../src/index.js';
import { jsonlFile, readRuns, runFileOpener } from '../src/node/index.js';
import { spansOf } from '../src/otel.js';
import { trialContext } from '../src/testing.js';
import { scriptedEval } from './helpers.js';

/** The error that the call throws. Fails when it throws nothing. */
function thrownBy(call: () => unknown): Error {
  try {
    call();
  } catch (error) {
    return error as Error;
  }
  throw new Error('the call did not throw');
}

const hooks = { expect: { getState: () => ({}), setState: () => undefined } };

describe('a key that is not an option', () => {
  it.each<[string, () => unknown, string]>([
    [
      'consoleReporter',
      () => consoleReporter({ verbos: true } as never),
      'consoleReporter: "verbos" is not an option; did you mean "verbose"?',
    ],
    [
      'readRuns',
      () => readRuns(['runs'], { runId: ['a'] } as never),
      'readRuns: "runId" is not an option; did you mean "runIds"?',
    ],
    [
      'rate',
      () => rate({ name: 'r', were: tag('a') } as never),
      'rate: "were" is not an option; did you mean "where"?',
    ],
    [
      'mean',
      () => mean({ name: 'm', scorer: 's', were: tag('a') } as never),
      'mean: "were" is not an option; did you mean "where"?',
    ],
    [
      'casesFromRows',
      () => casesFromRows([{ id: 'a', input: 1 }], { source: 's', line: [1] } as never),
      'casesFromRows: "line" is not an option; did you mean "lines"?',
    ],
    [
      'spansOf',
      () => spansOf([], { orign: 1 } as never),
      'spansOf: "orign" is not an option; did you mean "origin"?',
    ],
    [
      'jsonlFile',
      () => jsonlFile({ dir: 'out', paht: 'x' } as never),
      'jsonlFile: "paht" is not an option; did you mean "path"?',
    ],
    [
      'createTrialHooks',
      () => createTrialHooks({ ...hooks, refuse: () => undefined } as never),
      'createTrialHooks: "refuse" is not an option; did you mean "refused"?',
    ],
    [
      'trialContext',
      () => trialContext({ case: 'a' } as never),
      'trialContext: "case" is not an option; did you mean "caseId"?',
    ],
  ])('%s refuses it when it is called', (_, call, message) => {
    const thrown = thrownBy(call);
    expect(thrown).toBeInstanceOf(TypeError);
    expect(thrown.message).toBe(message);
  });

  it('is refused also when its value is undefined', () => {
    expect(thrownBy(() => consoleReporter({ verbos: undefined } as never)).message).toBe(
      'consoleReporter: "verbos" is not an option; did you mean "verbose"?',
    );
  });

  it('makes spansOf throw a misuse, because a task calls it', () => {
    expect(isMisuse(thrownBy(() => spansOf([], { orign: 1 } as never)))).toBe(true);
  });

  it('names the function when the options are not an object', () => {
    expect(thrownBy(() => rate(null as never)).message).toBe(
      'rate: options must be an object, got null',
    );
    expect(thrownBy(() => jsonlFile('out' as never)).message).toBe(
      'jsonlFile: options must be an object, got "out"',
    );
  });
});

describe('a file reporter whose file exists', () => {
  it('rejects with an Error whose cause is the error of the file system', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'trialkit-exists-')), 'run.jsonl');
    writeFileSync(path, '');
    const open = runFileOpener({ path }, 'jsonlFile', 'jsonl');
    const error = await open({ evalName: 'e', runId: 'r' }).then(
      () => undefined,
      (reason: unknown) => reason as Error & { cause?: { code?: string } },
    );
    expect(error?.message).toBe(
      `jsonlFile: ${path} already exists; delete it, or use { dir } for one file per run`,
    );
    expect(error?.cause?.code).toBe('EEXIST');
  });
});

describe('fromFunction', () => {
  it('takes a function that returns the reply, and turns its throw into a rejection', async () => {
    const reply = { text: '{}', model: 'm' };
    await expect(fromFunction('test:model', () => reply).generate({ messages: [] })).resolves.toBe(
      reply,
    );
    const failing = fromFunction('test:model', () => {
      throw new Error('down');
    });
    await expect(failing.generate({ messages: [] })).rejects.toThrow('down');
  });
});

describe('factory argument validation', () => {
  it.each<[string, () => unknown, RegExp]>([
    [
      'fromFunction id',
      () => fromFunction('' as never, () => ({ text: '', model: 'm' })),
      /fromFunction: id/,
    ],
    [
      'fromFunction non-string id',
      () => fromFunction(5 as never, () => ({ text: '', model: 'm' })),
      /fromFunction: id/,
    ],
    [
      'fromFunction generate',
      () => fromFunction('provider:model', 5 as never),
      /fromFunction: generate/,
    ],
    ['fromStream stream', () => fromStream(5 as never, () => ''), /fromStream: stream/],
    [
      'fromStream collect',
      () => fromStream(async function* () {}, 5 as never),
      /fromStream: collect/,
    ],
    ['rate name', () => rate({ name: '' }), /rate: name/],
    ['rate non-string name', () => rate({ name: 5 } as never), /rate: name/],
    ['rate where', () => rate({ name: 'r', where: null } as never), /rate: where/],
    ['rate non-function where', () => rate({ name: 'r', where: 5 } as never), /rate: where/],
    [
      'describeEval callback',
      () => createTestSuite('eval', { task: () => 'x' }, undefined as never),
      /describeEval:.*(callback|declare)/,
    ],
    [
      'reporter close',
      () =>
        createSuite(scriptedEval({ a: ['pass'] }), {
          reporters: [{ onEvent() {}, close: 'bad' }],
        } as never),
      /reporters\[0\]\.close/,
    ],
    [
      'reporter null close',
      () =>
        createSuite(scriptedEval({ a: ['pass'] }), {
          reporters: [{ onEvent() {}, close: null }],
        } as never),
      /reporters\[0\]\.close/,
    ],
    ['trialContext signal', () => trialContext({ signal: 5 } as never), /trialContext: signal/],
  ])('rejects an invalid %s at creation', (_, call, message) => {
    expect(call).toThrow(message);
  });
});

describe('trialContext', () => {
  it('keeps what the code gave it and checks each call as a trial does', () => {
    const ctx = trialContext({ caseId: 'c1', trial: 2 });
    expect([ctx.caseId, ctx.trial, ctx.signal.aborted]).toEqual(['c1', 2, false]);
    ctx.attach('reply', { ok: true });
    ctx.metric('latencyMs', 12);
    ctx.addUsage({ inputTokens: 3, outputTokens: 4 });
    ctx.addUsage({ inputTokens: 1 });
    expect(ctx.attachments).toEqual([{ name: 'reply', value: { ok: true } }]);
    expect(ctx.metrics).toEqual({ latencyMs: 12 });
    expect(ctx.usage).toMatchObject({ inputTokens: 4, outputTokens: 4 });
    expect(() => ctx.attach('map', new Map())).toThrow(TypeError);
    expect(() => ctx.metric('bad', Number.NaN)).toThrow(RangeError);
    expect(() => ctx.skip('not today')).toThrow();
  });

  it('keeps logs and spans, trace id and the supplied abort signal', () => {
    const controller = new AbortController();
    const ctx = trialContext({ signal: controller.signal });
    ctx.log('started', { step: 1 });
    ctx.span({ name: 'chat', spanId: 'span', attributes: {}, status: 'ok' });
    ctx.traceId = 'trace';
    expect(ctx.signal).toBe(controller.signal);
    expect(ctx.traceId).toBe('trace');
    expect(ctx.spans).toMatchObject([{ name: 'chat', spanId: 'span' }]);
    expect(ctx.attachments).toMatchObject([
      { name: 'trialkit.log.v1', value: { message: 'started', data: { step: 1 } } },
    ]);
    controller.abort();
    expect(ctx.signal.aborted).toBe(true);
    expect(() => trialContext(null as never)).toThrow(TypeError);
    const nullFields = trialContext({ caseId: null, trial: null, signal: null } as never);
    expect([nullFields.caseId, nullFields.trial, nullFields.signal.aborted]).toEqual([
      'case',
      1,
      false,
    ]);
  });

  it('has defaults, and refuses a wrong value', () => {
    const ctx = trialContext();
    expect([ctx.caseId, ctx.trial, ctx.usage, ctx.metrics]).toEqual(['case', 1, undefined, {}]);
    expect(thrownBy(() => trialContext({ trial: 0 })).message).toBe(
      'trialContext: trial must be a positive integer, got 0',
    );
    expect(thrownBy(() => trialContext({ caseId: '' })).message).toBe(
      'trialContext: caseId must be a non-empty string, got ""',
    );
  });
});
