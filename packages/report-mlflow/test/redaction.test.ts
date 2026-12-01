import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { EntryCursor, type Fetch, MlflowApi } from '../src/client.js';

const fixtures = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/mlflow-redaction.json', import.meta.url), 'utf8'),
) as { name: string; token: string; body: string; shown: string }[];

function create(fetch: Fetch, token: string) {
  return new MlflowApi('http://mlflow.test', token, () => fetch, 1000).createRun({
    experimentId: '1',
    name: 'redaction',
    startTime: 0,
    tags: new EntryCursor([]),
  });
}

describe.each(fixtures)('$name', ({ token, body, shown }) => {
  it('redacts JSON strings before displaying HTTP errors', async () => {
    const error: unknown = await create(
      async () => ({ ok: false, status: 500, text: async () => body }),
      token,
    ).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(shown);
    expect(inspect(error, { depth: 8 })).not.toContain(token.trim());
  });

  it('redacts JSON strings in nested transport causes', async () => {
    const error: unknown = await create(async () => {
      throw new Error(body, { cause: new Error(body, { cause: new Error(body) }) });
    }, token).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(Error);
    let cause = (error as Error).cause;
    for (let depth = 0; depth < 3; depth++) {
      expect(cause).toBeInstanceOf(Error);
      expect((cause as Error).message).toBe(shown);
      cause = (cause as Error).cause;
    }
    expect(inspect(error, { depth: 8 })).not.toContain(token.trim());
  });
});

it.each(fixtures.filter(({ name }) => /malformed|unterminated|plain/.test(name)))(
  'redacts malformed successful replies: $name',
  async ({ token, body, shown }) => {
    const error: unknown = await create(
      async () => ({ ok: true, status: 200, text: async () => body }),
      token,
    ).catch((failure: unknown) => failure);
    expect((error as Error).message).toContain('not JSON');
    expect((error as Error).message).toContain(shown);
  },
);

it('redacts an escaped token before clipping a server body', async () => {
  const token = 'syntheticcredential';
  const error: unknown = await create(
    async () => ({
      ok: false,
      status: 500,
      text: async () =>
        `{"message":"${'x'.repeat(275)}\\u0073yntheticcredential${'x'.repeat(50)}"}`,
    }),
    token,
  ).catch((failure: unknown) => failure);
  expect((error as Error).message).toContain('[redacted]');
  expect((error as Error).message).not.toContain('\\u0073ynthetic');
});
