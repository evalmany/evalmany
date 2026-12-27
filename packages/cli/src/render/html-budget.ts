import { Html, raw, html as renderHtml } from '@evalmany/core/internal';
import { HTML_BYTES } from './limits.js';

type Value = Html | string | number | boolean | null | undefined | readonly Value[];

/** The page must be replaced by the documented size notice. */
export class HtmlLimitError extends Error {}

const ESCAPE_EXTRA: Record<string, number> = { '&': 4, '<': 3, '>': 3, '"': 5, "'": 4 };

function escapedBytes(text: string, limit: number): number {
  let bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > limit) throw new HtmlLimitError();
  for (const match of text.matchAll(/[&<>"']/g)) {
    bytes += ESCAPE_EXTRA[match[0]] ?? 0;
    if (bytes > limit) throw new HtmlLimitError();
  }
  return bytes;
}

function valueBytes(value: Value, limit: number): number {
  const pending: Value[] = [value];
  let bytes = 0;
  while (pending.length > 0) {
    const item = pending.pop();
    if (item === null || item === undefined || item === false) continue;
    if (Array.isArray(item)) {
      for (const child of item) pending.push(child);
    } else if (item instanceof Html) {
      bytes += Buffer.byteLength(item.text, 'utf8');
    } else {
      bytes += escapedBytes(String(item), limit - bytes);
    }
    if (bytes > limit) throw new HtmlLimitError();
  }
  return bytes;
}

/** Count escaped bytes before the template allocates its output. */
export function html(strings: TemplateStringsArray, ...values: Value[]): Html {
  let bytes = 0;
  for (let index = 0; index < strings.length; index++) {
    bytes += Buffer.byteLength(strings[index] ?? '', 'utf8');
    if (bytes > HTML_BYTES) throw new HtmlLimitError();
    bytes += valueBytes(values[index], HTML_BYTES - bytes);
  }
  return renderHtml(strings, ...values);
}

/** Stop formatting a list as soon as the list alone cannot fit in the page. */
export function htmlList<T>(
  items: Iterable<T>,
  render: (item: T, index: number) => Html,
  limit = HTML_BYTES,
): Html {
  const parts: string[] = [];
  let bytes = 0;
  let index = 0;
  for (const item of items) {
    const part = render(item, index++).text;
    bytes += Buffer.byteLength(part, 'utf8');
    if (bytes > limit) throw new HtmlLimitError();
    parts.push(part);
  }
  return raw(parts.join(''));
}
