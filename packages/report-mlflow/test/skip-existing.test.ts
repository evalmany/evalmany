import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mlflowReporter } from '../src/index.js';
import { uploadJsonl } from '../src/node/index.js';
import { type FakeMlflow, type FakeRun, fakeMlflow } from './fake-mlflow.js';
import { host } from './helpers.js';

interface Case {
  name: string;
  description: string;
  runId?: string;
  options: { token?: string };
  existing: { id: string; experimentId: string; startTime: number; tags: Record<string, string> }[];
  searchReply?: { status: number; body?: unknown; text?: string };
  calls: { method: string; path: string; body?: unknown }[];
  uploaded?: boolean;
  skipped?: string[];
  error?: { contains: string[]; excludes: string[] };
  runsOnServer: number;
}

const fixture = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/mlflow-skip-existing.json', import.meta.url),
    'utf8',
  ),
) as { source: string; experiments: { id: string; name: string }[]; cases: Case[] };

const SEARCH = '/api/2.0/mlflow/runs/search';
const events = (
  JSON.parse(
    readFileSync(new URL(`../../../spec/fixtures/${fixture.source}`, import.meta.url), 'utf8'),
  ) as {
    events: (Record<string, unknown> & { runId: string })[];
  }
).events;
const RUN_ID = String(events[0]?.runId);

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'evalmany-skip-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function seeded(existing: Case['existing'], reply: Case['searchReply']): FakeMlflow {
  const server = fakeMlflow({
    experiments: fixture.experiments,
    intercept: (call) =>
      reply !== undefined && call.path === SEARCH
        ? new Response(reply.text ?? JSON.stringify(reply.body), {
            status: reply.status,
            headers: { 'content-type': 'application/json' },
          })
        : undefined,
  });
  for (const { id, experimentId, startTime, tags } of existing) {
    server.runs.push({
      id,
      experimentId,
      name: undefined,
      status: 'FINISHED',
      startTime,
      endTime: undefined,
      tags: new Map(Object.entries(tags)),
      params: new Map(),
      metrics: [],
    } satisfies FakeRun);
  }
  return server;
}

function fill<T>(value: T, runId: string): T {
  return JSON.parse(
    JSON.stringify(value)
      .replaceAll('{{runId}}', JSON.stringify(runId).slice(1, -1))
      .replaceAll('{{skipExisting}}', 'skipExisting'),
  );
}

async function write(name: string, runId: string, source = events): Promise<string> {
  const file = join(dir, name);
  const lines = source.map((event) => JSON.stringify({ ...event, runId }));
  await writeFile(file, `${lines.join('\n')}\n`);
  return file;
}

/** Checks what the case says the upload returned, or the error that it threw. */
async function checkOutcome(
  item: Case,
  runId: string,
  file: string,
  attempt: ReturnType<typeof uploadJsonl>,
  info: { mock: { calls: unknown[][] } },
): Promise<void> {
  if (!item.error) {
    const result = await attempt;
    const reasons = fill(item.skipped ?? [], runId);
    expect(result.skipped).toEqual(reasons.map((reason) => ({ file, reason })));
    expect(result.runs).toHaveLength(item.uploaded ? 1 : 0);
    expect(info.mock.calls.map(([line]) => line)).toEqual(reasons);
    return;
  }
  const failure = await attempt.then(
    () => undefined,
    (error: unknown) => error as Error,
  );
  const message = failure?.message ?? '';
  expect(message.startsWith(`uploadJsonl: ${file}: `)).toBe(true);
  for (const text of fill(item.error.contains, runId)) expect(message).toContain(text);
  for (const text of fill(item.error.excludes, runId)) expect(message).not.toContain(text);
  expect(info.mock.calls).toEqual([]);
}

function checkRequests(item: Case, runId: string, server: FakeMlflow): void {
  // A call without a body in the fixture is checked by method and path only.
  const expected = fill(item.calls, runId);
  expect(
    server.calls.slice(0, expected.length).map(({ method, path, body }, index) => ({
      method,
      path,
      ...(expected[index]?.body !== undefined && { body }),
    })),
  ).toEqual(expected);
  if (item.options.token !== undefined) {
    expect(server.calls[0]?.headers['authorization']).toBe(`Bearer ${item.options.token}`);
  }
  expect(server.runs).toHaveLength(item.runsOnServer);
  if (item.error || !item.uploaded) {
    // A skipped or failed run sends nothing after the search.
    expect(server.calls).toHaveLength(item.calls.length);
  }
}

describe('uploadJsonl with skipExisting', () => {
  it.each(fixture.cases)('$name: $description', async (item) => {
    const runId = item.runId ?? RUN_ID;
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const server = seeded(
      fill(item.existing, runId),
      fill(item.searchReply ?? null, runId) ?? undefined,
    );
    const file = await write('a.jsonl', runId);
    const attempt = uploadJsonl([file], {
      host,
      experimentId: '7',
      fetch: server.fetch,
      skipExisting: true,
      ...item.options,
    });

    await checkOutcome(item, runId, file, attempt, info);
    checkRequests(item, runId, server);
  });

  it('uploads the other runs of the same call, and each run gets its own search', async () => {
    const server = seeded(
      [{ id: 'existing-1', experimentId: '7', startTime: 1, tags: { 'evalmany.run_id': RUN_ID } }],
      undefined,
    );
    const first = await write('a.jsonl', RUN_ID);
    const second = await write('b.jsonl', 'run-that-is-new');

    const result = await uploadJsonl([first, second], {
      host,
      experimentId: '7',
      fetch: server.fetch,
      skipExisting: true,
    });

    expect(result.runs.map(({ runId }) => runId)).toEqual(['run-that-is-new']);
    expect(result.skipped).toHaveLength(1);
    expect(server.calls.filter(({ path }) => path === SEARCH)).toHaveLength(2);
  });

  it('finds the run again after it uploaded it', async () => {
    const server = seeded([], undefined);
    const file = await write('a.jsonl', RUN_ID);
    const options = { host, experimentId: '7', fetch: server.fetch, skipExisting: true };

    expect((await uploadJsonl([file], options)).runs).toHaveLength(1);
    const again = await uploadJsonl([file], options);

    expect(again.runs).toEqual([]);
    expect(again.skipped[0]?.reason).toBe(
      `run ${RUN_ID} is already in MLflow as run run-1 (skipExisting)`,
    );
    expect(server.runs).toHaveLength(1);
  });

  it('searches an experiment that it finds by name', async () => {
    const server = seeded([], undefined);
    const file = await write('a.jsonl', RUN_ID);

    await uploadJsonl([file], {
      host,
      experimentName: 'other',
      fetch: server.fetch,
      skipExisting: true,
    });

    expect(server.calls[1]?.body).toMatchObject({ experiment_ids: ['8'] });
  });

  it('does not search by default', async () => {
    const server = seeded(
      [{ id: 'existing-1', experimentId: '7', startTime: 1, tags: { 'evalmany.run_id': RUN_ID } }],
      undefined,
    );
    const file = await write('a.jsonl', RUN_ID);

    const result = await uploadJsonl([file], { host, experimentId: '7', fetch: server.fetch });

    expect(result.runs).toHaveLength(1);
    expect(server.calls.some(({ path }) => path === SEARCH)).toBe(false);
    expect(server.runs).toHaveLength(2);
  });

  it('passes the options object on as it is, and reads skipExisting once', async () => {
    const server = seeded([], undefined);
    const file = await write('a.jsonl', RUN_ID);
    const reads: string[] = [];
    // Getters, and a `fetch` that the prototype supplies: a copy of the own properties loses both.
    class Options {
      get host() {
        return host;
      }
      get experimentId() {
        return '7';
      }
      get fetch() {
        return server.fetch;
      }
      get skipExisting() {
        reads.push('skipExisting');
        return false;
      }
    }

    const result = await uploadJsonl([file], new Options());

    expect(result.runs).toHaveLength(1);
    expect(server.runs).toHaveLength(1);
    expect(reads).toEqual(['skipExisting']);
  });

  it('refuses a value that is not true or false before it reads a file', async () => {
    await expect(
      uploadJsonl([], { host, experimentId: '7', skipExisting: 'yes' as unknown as boolean }),
    ).rejects.toThrow('uploadJsonl: skipExisting must be true or false, got "yes"');
  });

  it('is an option of the uploader only', () => {
    expect(() => mlflowReporter({ host, experimentId: '7', skipExisting: true } as never)).toThrow(
      'mlflowReporter: "skipExisting" is not an option',
    );
  });
});
