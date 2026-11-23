import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';

it('shows a failed htmx request as text in the status region', async () => {
  const source = await readFile(new URL('../static/studio.js', import.meta.url), 'utf8');
  const listeners = new Map<string, (...args: never[]) => void>();
  interface Element {
    textContent: string;
    className: string;
  }
  const status = {
    textContent: '',
    className: '',
    children: [] as Element[],
    replaceChildren(child: Element) {
      this.children = [child];
    },
  };
  const document = {
    body: {
      addEventListener(name: string, callback: (...args: never[]) => void) {
        listeners.set(name, callback);
      },
    },
    createElement: (name: string) => {
      expect(name).toBe('p');
      return { textContent: '', className: '' };
    },
    getElementById: (id: string) => (id === 'status' ? status : undefined),
  };
  runInNewContext(source, { document, crypto: { randomUUID: () => 'test-tab' } });
  const configure = listeners.get('htmx:configRequest') as
    | ((event: { detail: { headers: Record<string, string> } }) => void)
    | undefined;
  const listener = listeners.get('htmx:responseError') as
    | ((event: { detail: { xhr: { responseText: string; status: number } } }) => void)
    | undefined;
  expect(configure).toBeDefined();
  const headers: Record<string, string> = {};
  configure?.({ detail: { headers } });
  expect(headers['X-Studio-Tab']).toBe('test-tab');
  expect(listener).toBeDefined();
  listener?.({ detail: { xhr: { status: 400, responseText: '<script>bad</script>' } } });
  expect(status.className).not.toContain('error');
  expect(status.children[0]?.textContent).toContain('<script>bad</script>');
  expect(status.children[0]?.className).toContain('error');
  const sendError = listeners.get('htmx:sendError') as (() => void) | undefined;
  expect(sendError).toBeDefined();
  sendError?.();
  expect(status.children[0]?.textContent).toContain('Network error');
});
