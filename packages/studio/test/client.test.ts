import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';

it('shows a failed htmx request as text in the status region', async () => {
  const source = await readFile(new URL('../static/studio.js', import.meta.url), 'utf8');
  let listener:
    | ((event: { detail: { xhr: { responseText: string; status: number } } }) => void)
    | undefined;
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
      addEventListener(name: string, callback: typeof listener) {
        expect(name).toBe('htmx:responseError');
        listener = callback;
      },
    },
    createElement: (name: string) => {
      expect(name).toBe('p');
      return { textContent: '', className: '' };
    },
    getElementById: (id: string) => (id === 'status' ? status : undefined),
  };
  runInNewContext(source, { document });
  expect(listener).toBeDefined();
  listener?.({ detail: { xhr: { status: 400, responseText: '<script>bad</script>' } } });
  expect(status.className).not.toContain('error');
  expect(status.children[0]?.textContent).toContain('<script>bad</script>');
  expect(status.children[0]?.className).toContain('error');
});
