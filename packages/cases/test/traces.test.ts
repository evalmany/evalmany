import type { Dirent } from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import type { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { casesFromRows } from '@evalmany/core';
import { canonicalJson, sha256Hex } from '@evalmany/core/util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  casesFromTraces,
  readTraces,
  type TraceContent,
  type TraceProblem,
  writeTraceEvidence,
} from '../src/traces.js';
import { writeCases } from '../src/write.js';

vi.mock('../src/parser.cjs', async () => {
  const runtime = await vi.importActual<{ createRequire: typeof createRequire }>('node:module');
  return { requireFromModule: runtime.createRequire(import.meta.url) };
});

const simulated = vi.hoisted(() => ({
  entries: new Map<string, Dirent[]>(),
  pipes: new Set<string>(),
}));

// Exercise file modes even on a platform that cannot create a native pipe.
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof FsPromises>();
  return {
    ...fs,
    readdir: (path: string, options: { withFileTypes: true }) =>
      simulated.entries.get(path) ?? fs.readdir(path, options),
    stat: async (path: string) =>
      simulated.pipes.has(path) ? { isFile: () => false } : fs.stat(path),
  };
});

const folder = fileURLToPath(new URL('../../../spec/fixtures/traces/', import.meta.url));
const expected = JSON.parse(await readFile(join(folder, 'expected.json'), 'utf8')) as Record<
  string,
  {
    traceId: string;
    rootId: string;
    inputSpanId: string;
    id: string;
    start: string;
    normalizedSpans: unknown[];
    input: unknown;
    output: unknown;
    spans: number;
    service?: string;
    score?: number;
    scores?: Record<string, number>;
  }
>;
const skippedRedaction = JSON.parse(
  await readFile(join(folder, 'skipped-redaction.json'), 'utf8'),
) as {
  source: string;
  traceId: string;
  inputAttribute: string;
  scenarios: {
    name: string;
    policy: 'none' | 'replace' | 'throw' | 'omit-reason';
    skipped?: { traceId: string; reason: string }[];
    error?: string;
  }[];
};
const conflicts = JSON.parse(await readFile(join(folder, 'projection-conflicts.json'), 'utf8')) as {
  sources: string[];
  scenarios: {
    why: string;
    existing: { source: string; id?: string; input: unknown }[];
    repeat?: string;
    limit: number;
    accepted: string[];
    examined?: number;
    discarded: number;
    stopped: boolean;
  }[];
};
const unusable = JSON.parse(await readFile(join(folder, 'problems.json'), 'utf8')) as Record<
  string,
  {
    traces: number;
    traceIds?: string[];
    recordOrders?: string[][];
    rootAttributes?: Record<string, unknown>[];
    rootEnds?: number[];
    rootStatuses?: string[];
    problems: { line?: number; traceId?: string; reason: string }[];
  }
>;
const scoreBelow = JSON.parse(await readFile(join(folder, 'score-below.json'), 'utf8')) as {
  why: string;
  score?: number | string;
  matched: number;
}[];
const temporary: string[] = [];
async function scratch(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'evalmany-traces-'));
  temporary.push(path);
  return path;
}
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const anyValueDepth = JSON.parse(await readFile(join(folder, 'any-value-depth.json'), 'utf8')) as {
  depth: number;
  value?: string;
  reason?: string;
}[];

it.each(anyValueDepth)(
  'checks the AnyValue depth limit at $depth',
  async ({ depth, value, reason }) => {
    const leaf = 'leaf';
    let encoded: unknown = { stringValue: leaf };
    let decoded: unknown = value;
    for (let i = 0; i < depth; i++) {
      encoded = { arrayValue: { values: [encoded] } };
      decoded = [decoded];
    }
    const path = join(await scratch(), 'depth.json');
    await writeFile(
      path,
      JSON.stringify([
        {
          traceId: 'a'.repeat(32),
          spanId: 'b'.repeat(16),
          name: 'depth',
          startTimeUnixNano: '1',
          endTimeUnixNano: '2',
          attributes: [{ key: 'nested', value: encoded }],
        },
      ]),
    );

    const found = await readTraces([path]);
    if (reason !== undefined) {
      expect(found.traces).toEqual([]);
      expect(found.problems.map((problem) => problem.reason)).toEqual([reason]);
    } else {
      expect(found.problems).toEqual([]);
      expect(found.traces[0]?.spans[0]?.attributes?.['nested']).toEqual(decoded);
    }
  },
);

const projection = JSON.parse(await readFile(join(folder, 'projection.json'), 'utf8')) as {
  why: string;
  field: 'input' | 'output' | 'spans';
  depth?: number;
  valid: boolean;
}[];
describe('trace fixtures', () => {
  for (const [file, row] of Object.entries(expected)) {
    it(`reads and projects ${file}`, async () => {
      const found = await readTraces([join(folder, file)]);
      expect(found.problems).toEqual([]);
      expect(found.traces).toHaveLength(1);
      const trace = found.traces[0];
      expect(trace?.traceId).toBe(row.traceId);
      expect(trace?.rootSpanId).toBe(row.rootId);
      expect(trace?.spans).toHaveLength(row.spans);
      expect(trace?.start).toBe(row.start);
      expect(trace?.spans).toEqual(row.normalizedSpans);
      expect(trace?.spans[0]?.spanId).toBe(row.rootId);
      const result = await casesFromTraces(found.traces, { redact: null });
      const id = `trace-${await sha256Hex(canonicalJson(row.input))}`;
      expect(id).toBe(row.id);
      expect(result.cases).toHaveLength(1);
      expect(result.cases[0]).toMatchObject({
        id,
        input: row.input,
        tags: ['trace'],
        metadata: {
          'trace.id': row.traceId,
          'trace.spanId': row.inputSpanId,
          'trace.file': file,
        },
      });
      expect(result.cases[0]).not.toHaveProperty('expected');
      if (row.service) expect(result.cases[0]?.metadata?.['trace.service']).toBe(row.service);
      expect(result.evidence[0]).toMatchObject({ id, traceId: row.traceId, output: row.output });
      if (row.score !== undefined) expect(result.evidence[0]?.scores['quality']).toBe(row.score);
      if (row.scores !== undefined) expect(trace?.scores).toEqual(row.scores);
    });
  }

  // Both readers keep the listed traces and report the same problems.
  it.each(Object.entries(unusable))(
    'reports the problems of %s that problems.json lists',
    async (file, row) => {
      const path = join(folder, file);
      const found = await readTraces([path]);

      expect(found.traces).toHaveLength(row.traces);
      if (row.traceIds !== undefined) {
        expect(found.traces.map((trace) => trace.traceId)).toEqual(row.traceIds);
      }
      if (row.rootAttributes !== undefined) {
        expect(found.traces.map((trace) => trace.spans[0]?.attributes)).toEqual(row.rootAttributes);
      }
      if (row.rootEnds !== undefined) {
        expect(found.traces.map((trace) => trace.spans[0]?.end)).toEqual(row.rootEnds);
      }
      if (row.rootStatuses !== undefined) {
        expect(found.traces.map((trace) => trace.spans[0]?.status)).toEqual(row.rootStatuses);
      }
      if (row.recordOrders !== undefined) {
        expect(found.traces.map((trace) => trace.recordOrder)).toEqual(row.recordOrders);
      }
      expect(found.problems.map(({ file: _file, ...rest }) => rest)).toEqual(
        row.problems.map((problem) => ({
          ...problem,
          reason: problem.reason.replace('{file}', path),
        })),
      );
    },
  );

  it('distinguishes a bad record source from a trace finalization problem', async () => {
    const directory = join(folder, 'provenance');
    const provenance = JSON.parse(await readFile(join(directory, 'expected.json'), 'utf8')) as {
      files: string[];
      problems: TraceProblem[];
      trace: { file: string; traceId: string; recordOrder: string[]; spanOrder: string[] };
    };
    const found = await readTraces(provenance.files.map((file) => join(directory, file)));
    expect(found.problems).toEqual(
      provenance.problems.map((problem) => ({
        ...problem,
        file: join(directory, problem.file),
      })),
    );
    expect(found.traces).toHaveLength(1);
    const { spanOrder, ...trace } = provenance.trace;
    expect(found.traces[0]).toMatchObject(trace);
    expect(found.traces[0]?.spans.map((span) => span.spanId)).toEqual(spanOrder);
  });

  it('reports a folder without a .jsonl file as a problem, and still reads the other paths', async () => {
    const empty = join(await scratch(), 'empty');
    await mkdir(empty);

    const found = await readTraces([empty, join(folder, 'phoenix.jsonl')]);

    expect(found.traces).toHaveLength(1);
    expect(found.problems).toEqual([{ file: empty, reason: `no .jsonl file in ${empty}` }]);
  });

  it('reads regular nested exports in UTF-16 order, with no false empty-folder problem', async () => {
    const outer = await scratch();
    const root = join(outer, 'folder');
    const child = join(root, 'child');
    const other = join(outer, 'other');
    await mkdir(child, { recursive: true });
    await mkdir(other);
    const astral = join(child, '😀.jsonl');
    await writeFile(astral, await readFile(join(folder, 'phoenix.jsonl')));
    await writeFile(join(child, '！.jsonl'), await readFile(join(folder, 'langfuse.jsonl')));
    await writeFile(join(child, 'ignored.json'), 'invalid JSON');
    await writeFile(join(other, 'ignored.jsonl'), 'invalid JSON');
    await symlink(other, join(root, 'directory-link.jsonl'), 'junction');

    const found = await readTraces([`${child}/./😀.jsonl`, child, root, astral]);

    expect(found.problems).toEqual([]);
    expect(found.traces.map((trace) => trace.traceId)).toEqual([
      expected['phoenix.jsonl']?.traceId,
      expected['langfuse.jsonl']?.traceId,
    ]);
    await expect(readTraces([join(root, 'missing')])).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not open pipes or their links, but reports a broken link', async () => {
    const directory = await scratch();
    const entry = (name: string, kind: 'file' | 'link' | 'pipe') =>
      ({
        name,
        isDirectory: () => false,
        isFile: () => kind === 'file',
        isSymbolicLink: () => kind === 'link',
      }) as Dirent;
    await writeFile(
      join(directory, 'regular.jsonl'),
      await readFile(join(folder, 'phoenix.jsonl')),
    );
    const broken = join(directory, 'broken.jsonl');
    simulated.pipes.add(join(directory, 'pipe-link.jsonl'));
    simulated.entries.set(directory, [
      entry('pipe.jsonl', 'pipe'),
      entry('pipe-link.jsonl', 'link'),
      entry('regular.jsonl', 'file'),
      entry('broken.jsonl', 'link'),
    ]);
    try {
      const found = await readTraces([directory]);
      expect(found.traces.map((trace) => trace.traceId)).toEqual([
        expected['phoenix.jsonl']?.traceId,
      ]);
      expect(found.problems.map(({ file }) => file)).toEqual([broken]);
      expect(found.problems[0]?.reason).toMatch(/^cannot read the file \(/);
    } finally {
      simulated.entries.clear();
      simulated.pipes.clear();
    }
  });

  // The extension decides the format: a `.json` file is one document, and the same lines in a
  // `.jsonl` file are JSON Lines.
  it('reads a file that ends in .json as one document, and the same lines in a .jsonl file as lines', async () => {
    const dir = await scratch();
    const lines = `${JSON.stringify({ data: [] })}\n${JSON.stringify({ data: [] })}\n`;
    await writeFile(join(dir, 'rows.json'), lines);
    await writeFile(join(dir, 'rows.jsonl'), lines);

    const asDocument = await readTraces([join(dir, 'rows.json')]);
    const asLines = await readTraces([join(dir, 'rows.jsonl')]);

    expect(asDocument.problems).toMatchObject([{ line: 1, reason: 'invalid JSON' }]);
    expect(asLines.problems).toEqual([]);
  });

  it('takes undefined from a picker function for a missing value, and null for a value', async () => {
    const { traces } = await readTraces([join(folder, 'otel.jsonl')]);

    const missing = await casesFromTraces(traces, { redact: null, input: () => undefined });
    const nothing = await casesFromTraces(traces, { redact: null, input: () => null });
    const noOutput = await casesFromTraces(traces, { redact: null, output: () => undefined });

    expect(missing.cases).toEqual([]);
    expect(missing.skipped).toEqual([{ traceId: traces[0]?.traceId, reason: 'no input' }]);
    expect(nothing.cases[0]?.input).toBeNull();
    expect(Object.hasOwn(noOutput.evidence[0] ?? {}, 'output')).toBe(false);
  });

  it.each(skippedRedaction.scenarios)('reports skipped traces $name', async (row) => {
    const [source] = (await readTraces([join(folder, skippedRedaction.source)])).traces;
    if (source === undefined) throw new Error('fixture has no trace');
    const trace = { ...source, traceId: skippedRedaction.traceId };
    const redact = (content: TraceContent): Promise<TraceContent> => {
      expect(content).toMatchObject({
        input: null,
        traceId: trace.traceId,
        spanId: trace.rootSpanId,
        reason: `no ${skippedRedaction.inputAttribute}`,
      });
      expect(content).not.toHaveProperty('output');
      if (row.policy === 'throw') throw new Error(row.error);
      const redacted = { ...content, input: 'not a case', traceId: 'redacted-trace' };
      if (row.policy === 'omit-reason') delete redacted.reason;
      else redacted.reason = 'input unavailable';
      return Promise.resolve(redacted);
    };
    const projected = casesFromTraces([trace], {
      input: skippedRedaction.inputAttribute,
      redact: row.policy === 'none' ? null : redact,
    });
    if (row.error !== undefined) {
      await expect(projected).rejects.toThrow(row.error);
      return;
    }
    const result = await projected;
    expect(result.skipped).toEqual(row.skipped);
    expect(result.cases).toEqual([]);
    expect(result.evidence).toEqual([]);
  });

  it.each(['input.value', 'missing'])(
    'propagates the original redactor error for %s',
    async (input) => {
      const { traces } = await readTraces([join(folder, 'otel.jsonl')]);
      const refusal = new Error('app refused trace data');
      const redact = () => {
        throw refusal;
      };
      await expect(casesFromTraces(traces, { input, redact })).rejects.toBe(refusal);
    },
  );

  it('reports invalid lines and invalid traces without returning them', async () => {
    const result = await readTraces([join(folder, 'invalid.jsonl')]);
    expect(result.traces).toEqual([]);
    expect(result.problems).toHaveLength(3);
    expect(result.problems.every((problem) => problem.file === join(folder, 'invalid.jsonl'))).toBe(
      true,
    );
    expect(result.problems[0]?.line).toBe(1);
    expect(result.problems.map((item) => item.traceId).filter(Boolean)).toEqual([
      'dddddddddddddddddddddddddddddddd',
      'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
    ]);
  });

  it('applies the shared JSON text depth limit before parsing', async () => {
    const file = join(await scratch(), 'depth.jsonl');
    const deep = `{"data":[],"ignored":${'['.repeat(500)}0${']'.repeat(500)}}`;
    const quoted = JSON.stringify({ data: [], note: '['.repeat(600) });
    const valid = await readFile(join(folder, 'phoenix.jsonl'), 'utf8');
    await writeFile(file, `${deep}\n${quoted}\n${valid}`);
    const found = await readTraces([file]);
    expect(found.problems).toHaveLength(1);
    expect(found.problems[0]).toMatchObject({
      line: 1,
      reason: 'invalid JSON: nested deeper than 500 levels',
    });
    expect(found.traces).toHaveLength(1);
  });

  it('reports excessive nesting in embedded OTLP and Langfuse JSON', async () => {
    const found = await readTraces([join(folder, 'embedded-depth.jsonl')]);
    expect(found.traces).toEqual([]);
    expect(found.problems).toHaveLength(4);
    expect(found.problems.map((problem) => problem.reason)).toEqual(
      Array(4).fill('invalid JSON: nested deeper than 500 levels'),
    );
  });

  it('distinguishes deep JSON from plaintext in each embedded input and output', async () => {
    const rows = JSON.parse(await readFile(join(folder, 'embedded-json-syntax.json'), 'utf8')) as {
      name: string;
      text: string;
      expect: 'plaintext' | 'too-deep' | 'parsed';
      value?: unknown;
    }[];
    const variants = ['langfuse-input', 'langfuse-output', 'otel-input', 'otel-output'] as const;
    const entries = rows.flatMap((row, index) =>
      variants.map((variant, variantIndex) => {
        const id = (index * variants.length + variantIndex + 1).toString(16);
        const traceId = id.padStart(32, '0');
        const spanId = id.padStart(16, '0');
        const field = variant.endsWith('input') ? 'input' : 'output';
        const source = variant.startsWith('langfuse')
          ? {
              traceId,
              id: spanId,
              name: row.name,
              startTime: '2023-11-14T22:13:20Z',
              endTime: '2023-11-14T22:13:21Z',
              [field]: row.text,
            }
          : {
              trace_id: traceId,
              span_id: spanId,
              name: row.name,
              start_time_unix_nano: '1700000000000000000',
              end_time_unix_nano: '1700000001000000000',
              attributes: [
                { key: `${field}.value`, value: { string_value: row.text } },
                { key: `${field}.mime_type`, value: { string_value: 'application/json' } },
              ],
            };
        return { row, traceId, field, variant, source };
      }),
    );
    const file = join(await scratch(), 'embedded.jsonl');
    await writeFile(file, `${entries.map((entry) => JSON.stringify(entry.source)).join('\n')}\n`);
    const found = await readTraces([file]);
    const traces = new Map(found.traces.map((trace) => [trace.traceId, trace]));
    const problems = new Map(found.problems.map((problem) => [problem.traceId, problem]));
    for (const { row, traceId, field, variant } of entries) {
      const label = `${row.name}: ${variant}`;
      if (row.expect === 'too-deep') {
        expect(problems.get(traceId)?.reason, label).toBe(
          'invalid JSON: nested deeper than 500 levels',
        );
        expect(traces.has(traceId), label).toBe(false);
      } else {
        expect(problems.has(traceId), label).toBe(false);
        expect(traces.get(traceId)?.spans[0]?.attributes[`${field}.value`], label).toEqual(
          row.expect === 'parsed' ? row.value : row.text,
        );
      }
    }
  });

  it('rejects duplicate IDs, multiple roots and cycles, and does not invent an input', async () => {
    const result = await readTraces([join(folder, 'odd.jsonl')]);
    expect(result.problems.map((item) => item.traceId)).toEqual([
      '11111111111111111111111111111111',
      '22222222222222222222222222222222',
      '33333333333333333333333333333333',
    ]);
    expect(result.traces).toHaveLength(1);
    const draft = await casesFromTraces(result.traces, { redact: null });
    expect(draft.cases).toEqual([]);
    expect(draft.skipped[0]?.reason).toBe('no input.value');
  });

  it('reports the core span count and size limits as trace problems', async () => {
    const dir = await scratch();
    const traceId = '1234567890abcdef1234567890abcdef';
    const span = (index: number) => ({
      trace_id: traceId,
      span_id: (index + 1).toString(16).padStart(16, '0'),
      ...(index === 0 ? {} : { parent_span_id: '0000000000000001' }),
      name: 'span',
      start_time_unix_nano: '1700000000000000000',
      end_time_unix_nano: '1700000000000000001',
      attributes: [],
    });
    const file = join(dir, 'many.jsonl');
    await writeFile(
      file,
      JSON.stringify({ data: Array.from({ length: 1001 }, (_, index) => span(index)) }),
    );
    expect((await readTraces([file])).problems[0]?.reason).toContain('1000');
    const large = {
      ...span(0),
      attributes: [{ key: 'body', value: { string_value: 'x'.repeat(1_048_576) } }],
    };
    await writeFile(file, JSON.stringify({ data: [large] }));
    expect((await readTraces([file])).problems[0]?.reason).toContain('1048576');
  });

  it('enforces the 128 MiB limit across input files', async () => {
    const dir = await scratch();
    for (const [name, size] of [
      ['a.jsonl', 64 * 1024 * 1024],
      ['b.jsonl', 64 * 1024 * 1024 + 1],
    ] as const) {
      const file = await open(join(dir, name), 'w');
      try {
        await file.truncate(size);
      } finally {
        await file.close();
      }
    }
    await expect(readTraces([dir])).rejects.toThrow('134217728 bytes');
  });

  it('uses AND filters and redacts input, output and spans before hashing', async () => {
    const { traces } = await readTraces([join(folder, 'otel.jsonl')]);
    const selected = await casesFromTraces(traces, {
      where: { error: true, attributes: { deployment: 'prod' }, scoreBelow: { quality: 0.5 } },
      redact: (content) => ({
        ...content,
        input: 'redacted',
        output: 'safe',
        spans: content.spans.map((span) => ({ ...span, attributes: {} })),
      }),
    });
    expect(selected.cases[0]?.id).toBe(`trace-${await sha256Hex('"redacted"')}`);
    expect(selected.cases[0]?.input).toBe('redacted');
    expect(selected.evidence[0]?.output).toBe('safe');
    expect(
      selected.evidence[0]?.spans.every((span) => Object.keys(span.attributes).length === 0),
    ).toBe(true);
    expect(
      (await casesFromTraces(traces, { redact: null, where: { scoreBelow: { quality: 0.2 } } }))
        .matched,
    ).toBe(0);
    expect(
      (
        await casesFromTraces(traces, {
          redact: null,
          where: { attributes: { deployment: 'test' } },
        })
      ).matched,
    ).toBe(0);
  });

  it.each(scoreBelow)('shared score-below: $why', async (row) => {
    const source = (await readTraces([join(folder, 'otel.jsonl')])).traces[0];
    if (source === undefined) throw new Error('fixture has no trace');
    const trace = {
      ...source,
      scores: row.score === undefined ? {} : { quality: Number(row.score) },
    };
    let calls = 0;
    const result = await casesFromTraces([trace], {
      where: { scoreBelow: { quality: 1 } },
      redact: (content) => {
        calls++;
        return { ...content, scores: {} };
      },
    });
    expect(result.matched).toBe(row.matched);
    expect(result.cases).toHaveLength(row.matched);
    expect(calls).toBe(row.matched);
  });

  it('selects on the original scores before a redactor removes them', async () => {
    const { traces } = await readTraces([join(folder, 'otel.jsonl')]);
    let calls = 0;
    const redact = (content: TraceContent): TraceContent => {
      calls++;
      const redacted = { ...content, scores: {} };
      delete redacted.service;
      return redacted;
    };
    const result = await casesFromTraces(traces, {
      where: { scoreBelow: { quality: 0.5 } },
      redact,
    });
    expect(result.matched).toBe(1);
    expect(result.cases).toHaveLength(1);
    expect(Object.hasOwn(result.cases[0]?.metadata ?? {}, 'trace.service')).toBe(false);
    expect(result.evidence[0]?.scores).toEqual({});
    expect(calls).toBe(1);
    expect(
      (await casesFromTraces(traces, { where: { scoreBelow: { quality: 0.1 } }, redact })).matched,
    ).toBe(0);
    expect(calls).toBe(1);
  });

  it('preserves ordinary numeric input semantics while keeping timestamp tokens exact', async () => {
    const { traces, problems } = await readTraces([join(folder, 'langfuse-numeric-payload.jsonl')]);
    expect(problems).toEqual([]);
    const result = await casesFromTraces(traces, { redact: null });
    expect(result.cases[0]?.input).toEqual({
      start_time_unix_nano: 9007199254740992,
      nested: [9007199254740992],
    });
  });

  it('keeps an intValue key of a Langfuse payload as plain data', async () => {
    const { traces, problems } = await readTraces([
      join(folder, 'langfuse-int-value-payload.jsonl'),
    ]);
    expect(problems).toEqual([]);
    expect(traces.map((trace) => trace.spans[0]?.attributes['output.value'])).toEqual([
      { intValue: 5 },
      { a: { intValue: 5 } },
      [{ int_value: 5 }],
      { intValue: 5.5 },
    ]);
  });

  it.each(projection)('validates projection destinations: $why', async (row) => {
    const { traces } = await readTraces([join(folder, 'otel.jsonl')]);
    let value: unknown = 'safe';
    for (let level = 0; level < (row.depth ?? 0); level++) value = [value];
    if (row.field === 'spans') {
      value = [{ ...traces[0]?.spans[0], attributes: { private: '\ud800' } }];
    }
    const project = () =>
      casesFromTraces(traces, {
        redact: (content) =>
          ({
            ...content,
            input: 'safe',
            output: 'safe',
            spans: [],
            [row.field]: value,
          }) as TraceContent,
      });
    if (!row.valid) {
      await expect(project()).rejects.toThrow(`redact.${row.field}`);
      return;
    }
    const result = await project();
    const directory = await scratch();
    await writeCases(join(directory, 'cases.jsonl'), result.cases);
    await writeTraceEvidence(join(directory, 'evidence.jsonl'), result.evidence);
    expect(result.cases).toHaveLength(1);
  });

  it('snapshots reused nested redaction buffers before hashing and writing', async () => {
    const { traces } = await readTraces(
      ['otel.jsonl', 'langfuse.jsonl'].map((name) => join(folder, name)),
    );
    const buffer = { nested: { file: '' } };
    const result = await casesFromTraces(traces, {
      redact: (content) => {
        buffer.nested.file = content.file;
        return { ...content, input: buffer, output: buffer };
      },
    });
    buffer.nested.file = 'changed-after-projection';
    const directory = await scratch();
    const casesFile = join(directory, 'cases.jsonl');
    const evidenceFile = join(directory, 'evidence.jsonl');
    await writeCases(casesFile, result.cases);
    await writeTraceEvidence(evidenceFile, result.evidence);
    const rows = (await readFile(casesFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const evidence = (await readFile(evidenceFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(result.cases).toHaveLength(2);
    for (const [index, row] of result.cases.entries()) {
      const input = { nested: { file: row.metadata?.['trace.file'] } };
      expect(row.input).toEqual(input);
      expect(row.id).toBe(`trace-${await sha256Hex(canonicalJson(input))}`);
      expect(result.evidence[index]?.output).toEqual(input);
      expect(rows[index].input).toEqual(input);
      expect(evidence[index].output).toEqual(input);
    }
  });

  it('redacts provenance and score names before writing either file', async () => {
    const { traces } = await readTraces([join(folder, 'otel.jsonl')]);
    const trace = traces[0];
    if (trace === undefined) throw new Error('fixture has no trace');
    const sensitive = {
      ...trace,
      traceId: 'secret-trace',
      file: 'secret-file',
      start: 'secret-time',
      resource: { 'service.name': 'secret-service' },
      scores: { 'secret-score': 0.2 },
    };
    const result = await casesFromTraces([sensitive], {
      redact: (content) => ({
        ...content,
        input: 'safe',
        output: 'safe',
        spans: [],
        traceId: 'safe-trace',
        spanId: 'safe-span',
        start: 'safe-start',
        file: 'safe-file',
        service: 'safe-service',
        scores: { 'safe-score': 0.2 },
      }),
    });
    const directory = await scratch();
    const casesFile = join(directory, 'cases.jsonl');
    const evidenceFile = join(directory, 'cases.evidence.jsonl');
    await writeCases(casesFile, result.cases);
    await writeTraceEvidence(evidenceFile, result.evidence);
    const text = (await readFile(casesFile, 'utf8')) + (await readFile(evidenceFile, 'utf8'));
    expect(text).not.toContain('secret');
    expect(result.cases[0]?.metadata).toMatchObject({
      'trace.id': 'safe-trace',
      'trace.spanId': 'safe-span',
      'trace.start': 'safe-start',
      'trace.file': 'safe-file',
      'trace.service': 'safe-service',
    });
    expect(result.evidence[0]).toMatchObject({
      traceId: 'safe-trace',
      scores: { 'safe-score': 0.2 },
    });
  });

  it('drops duplicates, skips missing inputs, and stops only for another new case', async () => {
    const { traces } = await readTraces(
      ['langfuse.jsonl', 'phoenix.jsonl', 'otel.jsonl'].map((name) => join(folder, name)),
    );
    const limited = await casesFromTraces(traces, { redact: null, limit: 1 });
    expect(limited.cases[0]?.input).toEqual({ ticket: 'langfuse' });
    expect(limited.stoppedBy).toBe('limit');
    const repeated = await casesFromTraces(traces, { redact: null, input: () => 'same', limit: 1 });
    expect(repeated.cases).toHaveLength(1);
    expect(repeated.discarded).toBe(2);
    expect(repeated.stoppedBy).toBeUndefined();
    const missing = await casesFromTraces(traces, { redact: null, input: 'does.not.exist' });
    expect(missing.skipped).toHaveLength(3);
    expect(missing.cases).toEqual([]);
  });

  it.each(conflicts.scenarios)('reserves both keys: $why', async (row) => {
    const { traces } = await readTraces(conflicts.sources.map((name) => join(folder, name)));
    if (row.repeat !== undefined) {
      const repeat = traces.find((trace) => trace.file === row.repeat);
      if (repeat === undefined) throw new Error(`missing trace ${row.repeat}`);
      traces.push(repeat);
    }
    const existing = row.existing.map(({ source, id, input }) => {
      const caseId = id ?? expected[source]?.id;
      if (caseId === undefined) throw new Error(`missing fixture case ID for ${source}`);
      return { id: caseId, input };
    });
    const picked: string[] = [];
    const redacted: string[] = [];
    const result = await casesFromTraces(traces, {
      existing,
      limit: row.limit,
      output: (trace) => {
        picked.push(trace.traceId);
        return undefined;
      },
      redact: (content) => {
        redacted.push(content.traceId);
        return content;
      },
    });
    expect(redacted).toHaveLength(row.examined ?? traces.length);
    expect(picked).toEqual(redacted);
    const ids = row.accepted.map((source) => expected[source]?.id);
    expect(result.cases.map(({ id }) => id)).toEqual(ids);
    expect(result.evidence.map(({ id, traceId }) => [id, traceId])).toEqual(
      row.accepted.map((source) => [expected[source]?.id, expected[source]?.traceId]),
    );
    expect(result).toMatchObject({ matched: traces.length, discarded: row.discarded, skipped: [] });
    expect(result.stoppedBy).toBe(row.stopped ? 'limit' : undefined);
    expect(
      casesFromRows([...existing, ...result.cases], { source: 'combined' }).map(({ id }) => id),
    ).toEqual([...existing.map(({ id }) => id), ...ids]);
  });

  it('validates redaction and options before producing a result', async () => {
    const { traces } = await readTraces([join(folder, 'otel.jsonl')]);
    await expect(casesFromTraces(traces, {} as never)).rejects.toThrow('redact');
    await expect(
      casesFromTraces(traces, {
        redact: () => {
          throw new Error('no');
        },
      }),
    ).rejects.toThrow('no');
    await expect(
      casesFromTraces(traces, { redact: (content) => ({ ...content, input: NaN }) }),
    ).rejects.toThrow();
    await expect(
      casesFromTraces(traces, { redact: (content) => ({ ...content, scores: { bad: NaN } }) }),
    ).rejects.toThrow('redact.scores');
    await expect(
      casesFromTraces(traces, { redact: (content) => ({ ...content, traceId: '' }) }),
    ).rejects.toThrow('redact.traceId');
    await expect(
      casesFromTraces(traces, { redact: (content) => ({ ...content, service: 42 as never }) }),
    ).rejects.toThrow('redact.service');
    await expect(casesFromTraces(traces, { redact: null, limit: 0 })).rejects.toThrow('limit');
    await expect(
      casesFromTraces(traces, { redact: null, where: { error: null } as never }),
    ).rejects.toThrow('where.error');
  });

  it('does not copy rejected redactor values into errors', async () => {
    const { traces } = await readTraces([join(folder, 'otel.jsonl')]);
    const marker = 'redact-private-marker';
    const invalid: Array<[string, unknown]> = [
      ['input', { token: marker, bad: 1n }],
      ['output', { token: marker, bad: 1n }],
      ['redact', marker],
      ['traceId', { token: marker }],
      ['spanId', { token: marker }],
      ['start', { token: marker }],
      ['file', `private/${marker}`],
      ['service', { token: marker }],
      ['scores', marker],
      ['scores', { [marker]: marker }],
      ['spans', [{ ...traces[0]?.spans[0], end: marker }]],
    ];
    for (const [field, value] of invalid) {
      const error = await casesFromTraces(traces, {
        redact: (content) =>
          (field === 'redact' ? value : { ...content, [field]: value }) as TraceContent,
      }).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(TypeError);
      const message = (error as TypeError).message;
      expect(message).toContain(field === 'redact' ? 'redact' : `redact.${field}`);
      expect(message).not.toContain(marker);
      expect(message).toContain(typeof value);
      expect(Reflect.get(error as TypeError, Symbol.for('evalmany'))).toBe('misuse');
    }
  });

  it('does not expose exceptions while reading returned redaction data', async () => {
    const { traces } = await readTraces([join(folder, 'otel.jsonl')]);
    const secret = new Error('private sample marker');
    const getter = () => {
      throw secret;
    };
    for (const field of ['input', 'output', 'scores', 'file', 'spans', 'then']) {
      const error = await casesFromTraces(traces, {
        redact: (content) => Object.defineProperty({ ...content }, field, { get: getter }),
      }).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(TypeError);
      expect((error as TypeError).message).toContain(`redact.${field}`);
      expect((error as TypeError).message).not.toContain(secret.message);
      expect((error as TypeError).cause).toBeUndefined();
    }
    await expect(
      casesFromTraces(traces, {
        redact: () => {
          throw secret;
        },
      }),
    ).rejects.toBe(secret);
  });

  it('awaits a redactor thenable and reads its then property once', async () => {
    const { traces } = await readTraces([join(folder, 'otel.jsonl')]);
    let reads = 0;
    const result = await casesFromTraces(traces, {
      redact(content) {
        const thenable = Object.defineProperty({}, 'then', {
          get() {
            reads++;
            return (resolve: (value: TraceContent) => void) =>
              resolve({ ...content, input: 'reviewed' });
          },
        });
        return thenable as unknown as Promise<TraceContent>;
      },
    });
    expect(result.cases.map(({ input }) => input)).toEqual(['reviewed']);
    expect(reads).toBe(1);
  });

  it('reports malformed redactor fields as misuse and never accepts local paths', async () => {
    const { traces } = await readTraces([join(folder, 'otel.jsonl')]);
    const invalid: Array<[string, Partial<TraceContent>]> = [
      ['traceId', { traceId: ' \uFEFF ' }],
      ['spanId', { spanId: '\t' }],
      ['start', { start: '' }],
      ['file', { file: '/home/user/trace.jsonl' }],
      ['file', { file: 'C:\\Users\\user\\trace.jsonl' }],
      ['file', { file: 'C:trace.jsonl' }],
      ['service', { service: ' ' }],
      ['scores', { scores: { ' ': 1 } }],
      ['scores', { scores: { quality: NaN } }],
      ['scores', { scores: null as never }],
      ['spans', { spans: 'bad' as never }],
      ['input', { input: NaN }],
      ['output', { output: NaN }],
    ];
    for (const [field, change] of invalid) {
      const error = await casesFromTraces(traces, {
        redact: (content) => ({ ...content, ...change }),
      }).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      if (!(error instanceof TypeError))
        throw new Error(`expected ${field} misuse`, { cause: error });
      expect(error.message).toContain(`redact.${field}`);
      expect(Reflect.get(error, Symbol.for('evalmany'))).toBe('misuse');
    }
  });

  it('names every missing required redactor field as misuse', async () => {
    const { traces } = await readTraces([join(folder, 'otel.jsonl')]);
    for (const field of [
      'input',
      'spans',
      'scores',
      'traceId',
      'spanId',
      'start',
      'file',
    ] as const) {
      const error = await casesFromTraces(traces, {
        redact: (content) => {
          const partial: Partial<TraceContent> = { ...content };
          delete partial[field];
          return partial as TraceContent;
        },
      }).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      if (!(error instanceof TypeError))
        throw new Error(`expected missing ${field} misuse`, { cause: error });
      expect(error.message).toContain(`redact.${field}`);
      expect(Reflect.get(error, Symbol.for('evalmany'))).toBe('misuse');
    }
  });

  it('writes canonical evidence exclusively', async () => {
    const { traces } = await readTraces([join(folder, 'otel.jsonl')]);
    const { evidence } = await casesFromTraces(traces, { redact: null });
    const path = join(await scratch(), 'draft.evidence.jsonl');
    await writeTraceEvidence(path, evidence);
    expect(await readFile(path, 'utf8')).toBe(`${canonicalJson(evidence[0])}\n`);
    await expect(writeTraceEvidence(path, evidence)).rejects.toThrow('already exists');
  });

  it('groups a trace across files in path order and reads a repeated file once', async () => {
    const path = await scratch();
    const traceId = '1234567890abcdef1234567890abcdef';
    const span = (id: string, parent?: string) => ({
      trace_id: traceId,
      span_id: id,
      parent_span_id: parent,
      name: id,
      start_time_unix_nano: '1700000000000000000',
      end_time_unix_nano: '1700000000000000001',
      attributes: [],
    });
    await writeFile(
      join(path, 'a.jsonl'),
      `${JSON.stringify({ data: [span('2222222222222222', '1111111111111111')] })}\n`,
    );
    await writeFile(
      join(path, 'b.jsonl'),
      `${JSON.stringify({ data: [span('1111111111111111')] })}\n`,
    );
    const result = await readTraces([path, join(path, 'a.jsonl')]);
    expect(result.problems).toEqual([]);
    expect(result.traces[0]?.recordOrder).toEqual(['2222222222222222', '1111111111111111']);
    expect(result.traces[0]?.spans.map((item) => item.spanId)).toEqual([
      '1111111111111111',
      '2222222222222222',
    ]);
  });
});

const normalization = JSON.parse(await readFile(join(folder, 'normalization.json'), 'utf8')) as {
  why: string;
  mime?: string;
  start?: string;
  input?: unknown;
  id?: string;
  error?: string;
  normalizedStart?: string;
}[];
it.each(normalization)('normalizes trace boundaries: $why', async (row) => {
  const common = { traceId: '11111111111111111111111111111111', name: 'root' };
  const source =
    row.mime !== undefined
      ? {
          ...common,
          spanId: '1111111111111111',
          startTimeUnixNano: '1704067200000000000',
          endTimeUnixNano: '1704067200000000000',
          attributes: [
            { key: 'input.value', value: { stringValue: '{"hello":1}' } },
            { key: 'input.mime_type', value: { stringValue: row.mime } },
          ],
        }
      : {
          ...common,
          id: '1111111111111111',
          startTime: row.start,
          endTime: row.start,
          input: { hello: 1 },
        };
  const file = join(await scratch(), 'trace.json');
  await writeFile(file, JSON.stringify(source));
  const found = await readTraces([file]);
  if (row.error !== undefined) {
    expect(found.traces).toEqual([]);
    expect(found.problems[0]?.reason).toContain(row.error);
    return;
  }
  expect(found.problems).toEqual([]);
  const result = await casesFromTraces(found.traces, { redact: null });
  expect(result.cases[0]?.input).toEqual(row.input);
  expect(result.cases[0]?.id).toBe(row.id);
  if (row.normalizedStart !== undefined) expect(found.traces[0]?.start).toBe(row.normalizedStart);
});
