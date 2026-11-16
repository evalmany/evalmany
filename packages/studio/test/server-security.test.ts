import { request } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type StudioServer, startStudio } from '../src/server/server.js';

vi.mock('../src/server/spawn.js', () => ({
  spawnAction: () => ({
    lines: {
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'result',
          ok: true,
          value: {
            evalName: 'eval',
            config: {},
            cases: [{ id: 'a', input: 'a' }],
            casesEditable: true,
            policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
            scorers: [],
          },
        };
      },
    },
    abort() {},
    done: Promise.resolve({ code: 0, stderr: '' }),
  }),
}));

let studio: StudioServer;
beforeEach(async () => {
  studio = await startStudio('unused');
});
afterEach(async () => {
  await studio.close();
});

function headers(response: Response): void {
  expect(response.headers.get('content-security-policy')).toContain("script-src 'self'");
  expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  expect(response.headers.get('cache-control')).toBe('no-store');
}

async function requestWithHost(path: string, host: string): Promise<Response> {
  const result = Promise.withResolvers<Response>();
  const outgoing = request(`${studio.address}${path}`, { headers: { host } }, (response) => {
    response.resume();
    result.resolve(
      new Response(null, {
        status: response.statusCode ?? 500,
        headers: {
          'content-security-policy': response.headers['content-security-policy']?.toString() ?? '',
          'referrer-policy': response.headers['referrer-policy']?.toString() ?? '',
          'cache-control': response.headers['cache-control'] ?? '',
        },
      }),
    );
  });
  outgoing.on('error', result.reject);
  outgoing.end();
  return result.promise;
}
describe('local request authorization', () => {
  it('binds the actual socket to IPv4 loopback only', () => {
    const socket = studio.server.address();
    expect(socket).toMatchObject({ address: '127.0.0.1', family: 'IPv4' });
  });

  it('requires the exact Host and accepts the query token on every page GET', async () => {
    const wrongHost = await requestWithHost(`/?token=${studio.token}`, 'example.test');
    expect(wrongHost.status).toBe(403);
    headers(wrongHost);
    const first = await fetch(`${studio.address}/?token=${studio.token}`);
    expect(first.status).toBe(200);
    headers(first);
    expect(await first.text()).toContain('hx-headers=');
    const reload = await fetch(`${studio.address}/?token=${studio.token}`);
    expect(reload.status).toBe(200);
    headers(reload);
    expect(await reload.text()).toContain('hx-headers=');
    expect((await fetch(`${studio.address}/?token=${'0'.repeat(64)}`)).status).toBe(403);
    expect(
      (await fetch(`${studio.address}/?token=${studio.token}`, { method: 'HEAD' })).status,
    ).toBe(403);
    expect(
      (await fetch(`${studio.address}/`, { headers: { 'X-Studio-Token': studio.token } })).status,
    ).toBe(200);
    for (const path of ['/', '/stop', '/draft', '/run-pair', '/reset']) {
      const response = await fetch(`${studio.address}${path}?token=${studio.token}`, {
        method: 'POST',
        headers: { Origin: studio.address, 'Sec-Fetch-Site': 'same-origin' },
      });
      expect(response.status).toBe(403);
      headers(response);
    }
  });

  it('serves only allowlisted fixed assets without a token and never treats query tokens as headers', async () => {
    for (const [path, type] of [
      ['/static/htmx.min.js', 'javascript'],
      ['/static/studio.js', 'javascript'],
      ['/static/studio.css', 'text/css'],
    ]) {
      const response = await fetch(`${studio.address}${path}`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain(type);
      headers(response);
    }
    for (const path of [
      '/workspace',
      '/grid',
      '/trajectory?side=single&run=r&case=0&trial=1&from=0',
      '/report-link',
      '/static/not-present.css',
      '/unknown',
      '/report/unknown',
    ]) {
      const response = await fetch(`${studio.address}${path}?token=${studio.token}`);
      expect(response.status).toBe(403);
      headers(response);
    }
    const wrongHost = await requestWithHost('/static/htmx.min.js', 'evil.test');
    expect(wrongHost.status).toBe(403);
    headers(wrongHost);
  });

  it('rejects missing and wrong token headers, even with the right origin', async () => {
    const base = { Origin: studio.address, 'Sec-Fetch-Site': 'same-origin' };
    for (const token of [undefined, '', 'wrong', '0'.repeat(64)]) {
      const response = await fetch(`${studio.address}/stop`, {
        method: 'POST',
        headers: { ...base, ...(token === undefined ? {} : { 'X-Studio-Token': token }) },
      });
      expect(response.status).toBe(403);
      headers(response);
    }
  });

  it('requires both matching Origin and same-origin Fetch Metadata for POST', async () => {
    const token = { 'X-Studio-Token': studio.token };
    for (const extra of [
      { 'Sec-Fetch-Site': 'same-origin' },
      { Origin: 'http://example.test', 'Sec-Fetch-Site': 'same-origin' },
      { Origin: studio.address },
      { Origin: studio.address, 'Sec-Fetch-Site': 'cross-site' },
      { Origin: studio.address, 'Sec-Fetch-Site': 'same-site' },
    ]) {
      const response = await fetch(`${studio.address}/stop`, {
        method: 'POST',
        headers: { ...token, ...extra },
      });
      expect(response.status).toBe(403);
      headers(response);
    }
    const allowed = await fetch(`${studio.address}/stop`, {
      method: 'POST',
      headers: { ...token, Origin: studio.address, 'Sec-Fetch-Site': 'same-origin' },
    });
    expect(allowed.status).toBe(200);
    headers(allowed);
    const unknown = await fetch(`${studio.address}/unknown`, { headers: token });
    expect(unknown.status).toBe(400);
    headers(unknown);
  });
});
