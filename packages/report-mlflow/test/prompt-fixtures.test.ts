import { readFileSync } from 'node:fs';
import { isInfrastructureError } from '@trialkit/core';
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
  request: { method: string; path: string; query: Record<string, string> };
  result?: Prompt;
  error?: { infrastructure: boolean; message: string };
}

const { models, cases } = JSON.parse(readFileSync(FILE, 'utf8')) as {
  models: NonNullable<FakeOptions['models']>;
  cases: Case[];
};

describe('the MLflow prompt fixtures', () => {
  it('has cases', () => {
    // A file without cases would pass every test below.
    expect(cases.length).toBeGreaterThanOrEqual(20);
    expect(models.length).toBeGreaterThanOrEqual(8);
  });

  it.each(cases.map((fixture) => [fixture.why, fixture] as const))('%s', async (_why, fixture) => {
    const intercept = fixture.reply === undefined ? undefined : () => Response.json(fixture.reply);
    const server = fakeMlflow({ models, ...(intercept && { intercept }) });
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
