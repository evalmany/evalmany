import { rm } from 'node:fs/promises';
import { vi } from 'vitest';
import type { StudioServer } from '../src/server/server.js';

/**
 * Polls an observable condition without flooding the server. Call it after the server is listening
 * or the request under test has started. Sixty seconds is the observation allowance, and the
 * Vitest limit is longer. Failures include the last value.
 */
export async function poll<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
  let latest: T | undefined;
  await vi.waitFor(
    async () => {
      latest = await read();
      if (!ready(latest)) {
        const text = typeof latest === 'string' ? latest : JSON.stringify(latest);
        throw new Error(`Condition not met. Last value: ${text?.slice(-4000)}`);
      }
    },
    { interval: 50, timeout: 60_000 },
  );
  if (latest === undefined) throw new Error('Polling returned no value');
  return latest;
}

/**
 * Removes a test folder that a Studio child used as its working folder. Windows releases the
 * handles of a killed process shortly after it exits, so `rmdir` can fail with EBUSY at first;
 * Node retries that error with `maxRetries`.
 */
export function removeFolder(folder: string): Promise<void> {
  return rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/** Whether the process with this id still exists. A killed process stays visible until reaped. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A client whose server can change when a test restarts Studio. */
export function studioHarness(current: () => StudioServer) {
  async function get(path: string): Promise<string> {
    const studio = current();
    const response = await fetch(`${studio.address}${path}`, {
      headers: { 'X-Studio-Token': studio.token },
    });
    const text = await response.text();
    if (response.status !== 200) throw new Error(`GET ${path}: ${response.status} ${text}`);
    return text;
  }

  async function post(path: string, body?: URLSearchParams): Promise<Response> {
    const studio = current();
    const form = body && new URLSearchParams(body);
    if (form && !form.has('version')) {
      const workspace = await get('/workspace');
      const version = /name="version" value="([^"]+)"/.exec(workspace)?.[1];
      if (version) form.set('version', version);
    }
    return fetch(`${studio.address}${path}`, {
      method: 'POST',
      headers: {
        'X-Studio-Token': studio.token,
        Origin: studio.address,
        'Sec-Fetch-Site': 'same-origin',
      },
      ...(form ? { body: form } : {}),
    });
  }

  async function postText(path: string, body?: URLSearchParams): Promise<string> {
    const response = await post(path, body);
    const text = await response.text();
    if (response.status !== 200) throw new Error(`POST ${path}: ${response.status} ${text}`);
    return text;
  }

  async function until(path: string, text: string): Promise<string> {
    return poll(
      () => get(path),
      (value) =>
        value.includes(text) && (path !== '/workspace' || !value.includes('hx-trigger="every 1s"')),
    );
  }

  async function finish(): Promise<string> {
    return poll(
      () => get('/grid'),
      (value) => !value.includes('hx-trigger="every 1s"'),
    );
  }

  return { get, post, postText, until, finish };
}
