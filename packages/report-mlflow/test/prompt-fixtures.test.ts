import { readFileSync } from 'node:fs';
import { isInfrastructureError } from '@evalmany/core';
import { describe, expect, it } from 'vitest';
import { type LoadPromptOptions, loadPrompt, type Prompt } from '../src/index.js';
import { type FakeOptions, fakeMlflow } from './fake-mlflow.js';

// The file spec/fixtures/mlflow-prompts.json pins what `loadPrompt` sends to MLflow and what it makes
// of the reply. The Python tests read the same file, so the two implementations agree. See
// spec/mlflow.md for the file format.

const FILE = new URL('../../../spec/fixtures/mlflow-prompts.json', import.meta.url);

interface Case {
  why: string;
  options: { name: string; version?: number; alias?: string };
  reply?: unknown;
  httpError?: { status: number; body: string };
  request: { method: string; path: string; query: Record<string, string> };
  result?: Prompt;
  error?: { infrastructure: boolean; message: string };
}

type PeerCase = { name: string; path: string; status: number } & (
  | { error: { code: string; message: string } }
  | { modelVersion: Record<string, unknown>; exact?: boolean; absent?: string[] }
);

const { models, cases, peerCases } = JSON.parse(readFileSync(FILE, 'utf8')) as {
  models: NonNullable<FakeOptions['models']>;
  cases: Case[];
  peerCases: PeerCase[];
};

describe('the MLflow prompt fixtures', () => {
  it('has cases', () => {
    // A file without cases would pass every test below.
    expect(cases.length).toBeGreaterThanOrEqual(20);
    expect(models.length).toBeGreaterThanOrEqual(8);
    expect(peerCases.length).toBeGreaterThanOrEqual(15);
  });

  it.each(cases.map((fixture) => [fixture.why, fixture] as const))('%s', async (_why, fixture) => {
    const { httpError, reply } = fixture;
    const intercept = () => {
      if (httpError) return new Response(httpError.body, { status: httpError.status });
      return reply === undefined ? undefined : Response.json(reply);
    };
    const server = fakeMlflow({ models, intercept });
    const options = { host: 'http://mlflow.test', fetch: server.fetch, ...fixture.options };

    // Exactly one of the two says what the call must do.
    expect((fixture.result === undefined) !== (fixture.error === undefined)).toBe(true);
    const outcome = await loadPrompt(options as unknown as LoadPromptOptions).then(
      (prompt) => ({ prompt }),
      (error: Error) => ({ error }),
    );

    if (fixture.error) {
      expect(outcome).toHaveProperty('error');
      const { error } = outcome as { error: Error };
      expect(error.message).toBe(fixture.error.message);
      expect(isInfrastructureError(error)).toBe(fixture.error.infrastructure);
    } else {
      expect(outcome).toEqual({ prompt: fixture.result });
    }
    expect(server.calls.map(({ method, path, query }) => ({ method, path, query }))).toEqual([
      fixture.request,
    ]);
  });

  it('has a case for each kind of reply and each kind of error', () => {
    const errors = cases.filter((fixture) => fixture.error);
    expect(errors.some((fixture) => fixture.error?.infrastructure)).toBe(true);
    expect(errors.some((fixture) => fixture.error?.infrastructure === false)).toBe(true);
    expect(cases.some((fixture) => fixture.options.alias !== undefined)).toBe(true);
    expect(cases.some((fixture) => fixture.options.version !== undefined)).toBe(true);
    expect(cases.some((fixture) => Array.isArray(fixture.result?.template))).toBe(true);
    expect(cases.some((fixture) => typeof fixture.result?.template === 'string')).toBe(true);
  });
});

describe('the MLflow registry peer', () => {
  it.each(peerCases)('$name', async (row) => {
    const server = fakeMlflow({ models });
    const reply = await server.fetch(`http://mlflow.test${row.path}`, {
      method: 'GET',
      headers: {},
      signal: new AbortController().signal,
      redirect: 'manual',
    });
    expect(reply.status).toBe(row.status);
    const body: Record<string, unknown> = JSON.parse(await reply.text());
    if ('error' in row) {
      expect(body['error_code']).toBe(row.error.code);
      expect(body['message']).toContain(row.error.message);
    } else if (row.exact) {
      expect(body).toEqual({ model_version: row.modelVersion });
    } else {
      const version = body['model_version'];
      expect(version).toMatchObject(row.modelVersion);
      for (const key of row.absent ?? []) expect(version).not.toHaveProperty(key);
    }
  });
});
