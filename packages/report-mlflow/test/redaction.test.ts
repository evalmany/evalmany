import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { EntryCursor, type Fetch, MlflowApi } from '../src/client.js';
import { loadPrompt } from '../src/prompt.js';

const fixtures = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/mlflow-redaction.json', import.meta.url), 'utf8'),
) as { name: string; token: string; body: string; shown: string }[];
const cutTokens = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/mlflow-redaction-cut.json', import.meta.url),
    'utf8',
  ),
) as { name: string; padding: number; token: string; encoded: string }[];

function create(fetch: Fetch, token: string) {
  return new MlflowApi('http://mlflow.test', token, () => fetch, 1000).createRun({
    experimentId: '1',
    name: 'redaction',
    startTime: 0,
    tags: new EntryCursor([]),
  });
}

describe('Basic auth from the README', () => {
  it.each(['refused request', 'transport failure'])(
    'keeps credentials out of a %s',
    async (mode) => {
      const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
      const snippet = /### Basic auth[\s\S]*?```ts\n([\s\S]*?)\n```/.exec(readme)?.[1];
      if (snippet === undefined) throw new Error('Basic auth example not found');
      const source = stripTypeScriptTypes(`${snippet}\nexport { basicFetch };`);
      const href = `data:text/javascript,${encodeURIComponent(source)}`;
      // Load the snippet extracted at runtime, not a copy of it in the test.
      const { basicFetch } = (await import(/* @vite-ignore */ href)) as {
        basicFetch: (username: string, password: string) => Fetch;
      };
      const username = 'readme-user';
      const password = 'secret:\ncafé';
      const seen: Headers[] = [];
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        seen.push(new Request(url, init).headers);
        if (mode === 'transport failure') throw new TypeError('fetch failed');
        return new Response('authentication refused', { status: 401 });
      });
      try {
        const error: unknown = await loadPrompt({
          host: 'http://mlflow.test',
          name: 'triage',
          version: 1,
          fetch: basicFetch(username, password),
        }).catch((failure: unknown) => failure);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain(
          mode === 'transport failure'
            ? 'failed: fetch failed'
            : 'returned 401: authentication refused',
        );
        expect(seen).toHaveLength(1);
        const encoded = /^Basic ([A-Za-z0-9+/]+={0,2})$/.exec(
          seen[0]?.get('authorization') ?? '',
        )?.[1];
        if (encoded === undefined) throw new Error('request did not carry a legal Basic header');
        expect(Buffer.from(encoded, 'base64').toString('utf8')).toBe(`${username}:${password}`);
        const shown = inspect(error, { depth: 8 });
        for (const secret of [username, password, encoded]) expect(shown).not.toContain(secret);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );
});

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

  it('redacts transport error text and discards the original exception', async () => {
    const error: unknown = await create(async () => {
      throw new Error(body, { cause: new Error(body, { cause: new Error(body) }) });
    }, token).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(shown);
    expect((error as Error).cause).toBeUndefined();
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

describe('an error body that is longer than 64 KiB', () => {
  const token = 'syntheticcredential';
  const failureOf = async (body: string) =>
    (
      (await create(async () => ({ ok: false, status: 500, text: async () => body }), token).catch(
        (failure: unknown) => failure,
      )) as Error
    ).message;

  it('is shown up to its first 65,536 characters, with an ellipsis', async () => {
    expect(await failureOf(`${'x'.repeat(100)}${' '.repeat(70_000)}tail`)).toBe(
      `mlflow: POST /api/2.0/mlflow/runs/create returned 500: ${'x'.repeat(100)}…`,
    );
  });

  it.each([
    [65_536, 'x'],
    [65_537, 'x…'],
  ])('is cut only above 65,536 characters: %i characters', async (length, shown) => {
    expect(await failureOf(`x${' '.repeat(length - 1)}`)).toBe(
      `mlflow: POST /api/2.0/mlflow/runs/create returned 500: ${shown}`,
    );
  });

  it('never shows the start of a token that the limit cuts', async () => {
    expect(await failureOf(`${' '.repeat(65_536 - 10)}${token}`)).toBe(
      'mlflow: POST /api/2.0/mlflow/runs/create returned 500: …',
    );
  });
});

it.each(cutTokens)('hides a cut $name', async ({ token, padding, encoded }) => {
  const error: unknown = await create(
    async () => ({ ok: false, status: 500, text: async () => ' '.repeat(padding) + encoded }),
    token,
  ).catch((failure: unknown) => failure);
  expect((error as Error).message).toBe('mlflow: POST /api/2.0/mlflow/runs/create returned 500: …');
});

it('cuts the text of a reply that is not JSON like an error body', async () => {
  const error: unknown = await create(
    async () => ({ ok: true, status: 200, text: async () => `x${' '.repeat(70_000)}tail` }),
    'syntheticcredential',
  ).catch((failure: unknown) => failure);
  expect((error as Error).message.endsWith('replied with text that is not JSON: x…')).toBe(true);
});
