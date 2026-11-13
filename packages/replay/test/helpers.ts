import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import type { CassetteEntry } from '../src/index.js';

const folders: string[] = [];
afterAll(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A new empty folder in the temporary directory, named from `prefix`, removed after the test file. */
export function tempFolder(prefix: string): string {
  const folder = mkdtempSync(join(tmpdir(), prefix));
  folders.push(folder);
  return folder;
}

/** The URL of the API that most tests call. Nothing listens there: no test sends a real request. */
export const CHAT = 'https://api.example.test/v1/chat';

/** One call that a fake `fetch` or a local server received. */
export interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** A response with a JSON body and the header `content-type: application/json`, as an API sends it. */
export function json(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  if (!headers.has('content-type')) headers.set('content-type', 'application/json');
  return new Response(JSON.stringify(body), { ...init, headers });
}

export type FakeFetch = typeof fetch & { calls: Call[] };

/**
 * A `fetch` that answers each call with `answer(call, n)`, where `n` counts the calls from 1. It
 * keeps the calls. It reads the request through `new Request(input, init)`, as a real `fetch` does,
 * so it throws when the caller already used up the body of a `Request`.
 */
export function fakeFetch(
  answer: (call: Call, n: number) => Response | Promise<Response>,
): FakeFetch {
  const calls: Call[] = [];
  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const call = {
      method: request.method,
      url: request.url,
      headers: Object.fromEntries(request.headers),
      body: await request.text(),
    };
    calls.push(call);
    return answer(call, calls.length);
  };
  return Object.assign(fake, { calls });
}

/** A `fetch` whose reply to the nth call is `{ reply: n }`: the order of the replies shows. */
export function numberedFetch(): FakeFetch {
  return fakeFetch((_call, n) => json({ reply: n }));
}

/** A call that asks `question`: a POST with a JSON body. */
export function ask(fetch: typeof globalThis.fetch, question: string): Promise<Response> {
  return fetch(CHAT, { method: 'POST', body: JSON.stringify({ question }) });
}

/** The entry for the call that `ask` makes with `question`, with one 200 response for each reply. */
export function entryOf(question: string, ...replies: unknown[]): CassetteEntry {
  return {
    request: { method: 'POST', url: CHAT, body: { question } },
    responses: replies.map((body) => ({ status: 200, body })),
  };
}

export interface Answer {
  status?: number;
  type?: string;
  body: string;
}

export interface LocalServer {
  /** For example `http://127.0.0.1:41234`. */
  url: string;
  calls: Call[];
  close(): Promise<void>;
}

/** A server on this machine, on a free port. The global `fetch` can call it. */
export async function startServer(answer: (call: Call, n: number) => Answer): Promise<LocalServer> {
  const calls: Call[] = [];
  const server = createServer((request, response) => {
    const chunks: Uint8Array[] = [];
    request.on('data', (chunk: Uint8Array) => chunks.push(chunk));
    request.on('end', () => {
      const call: Call = {
        method: request.method ?? '',
        url: `http://${request.headers.host}${request.url}`,
        headers: Object.fromEntries(
          Object.entries(request.headers).map(([name, value]) => [name, String(value)]),
        ),
        body: Buffer.concat(chunks).toString('utf8'),
      };
      calls.push(call);
      const { status = 200, type = 'application/json', body } = answer(call, calls.length);
      response.writeHead(status, { 'content-type': type });
      response.end(body);
    });
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', () => listening.resolve());
  await listening.promise;
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    close: () => {
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      // The global `fetch` keeps its connections open, and `close` would wait for them.
      server.closeAllConnections();
      return closed.promise;
    },
  };
}
