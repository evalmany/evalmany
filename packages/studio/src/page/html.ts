/** HTML produced by the template tag; interpolated strings are always escaped. */
export class Html {
  readonly text: string;

  constructor(text: string) {
    this.text = text;
  }
}

type HtmlValue = Html | string | number | boolean | null | undefined | readonly HtmlValue[];

export function html(strings: TemplateStringsArray, ...values: HtmlValue[]): Html {
  let result = strings[0] ?? '';
  for (let index = 0; index < values.length; index++) {
    result += render(values[index]) + (strings[index + 1] ?? '');
  }
  return new Html(result);
}

function render(value: HtmlValue): string {
  if (value instanceof Html) return value.text;
  if (Array.isArray(value)) return value.map(render).join('');
  if (value === null || value === undefined || value === false) return '';
  return String(value).replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return entities[character] ?? character;
  });
}

/** A boolean attribute such as `disabled` or `checked` when `on`; the name is not escaped. */
export function flag(name: string, on: boolean): Html | undefined {
  return on ? new Html(` ${name}`) : undefined;
}

/** The attribute that makes htmx swap an element of a response into the page where it has its id. */
export function oob(on: boolean, swap = 'outerHTML'): Html | undefined {
  return on ? new Html(` hx-swap-oob="${swap}"`) : undefined;
}

/**
 * The attributes of a button that must not replace the editor: it swaps Results, and the Reset
 * button, which is off while an action runs. Out-of-band parts of the answer still apply.
 */
export const RESULTS_SWAP = new Html(
  ' hx-target="#results" hx-select="#results" hx-swap="outerHTML" hx-select-oob="#reset,#form-version"',
);

const ELLIPSIS = '…';
const ELLIPSIS_BYTES = 3;

function utf8Bytes(character: string): number {
  const code = character.codePointAt(0) ?? 0;
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  return code < 0x10000 ? 3 : 4;
}

/**
 * The start of `text` that fits in `limit` UTF-8 bytes together with the mark `…`, cut between
 * characters. A text that fits is returned unchanged. It reads at most `limit` bytes of `text`.
 */
export function clip(text: string, limit: number): string {
  if (text.length * 3 <= limit) return text;
  const room = limit - ELLIPSIS_BYTES;
  let bytes = 0;
  let end = 0;
  let keep = 0;
  for (const character of text) {
    bytes += utf8Bytes(character);
    if (bytes > limit) return `${text.slice(0, keep)}${ELLIPSIS}`;
    end += character.length;
    if (bytes <= room) keep = end;
  }
  return text;
}

/** One line of `value` for a list: a string as it is, any other value as JSON, clipped to `limit` bytes. */
export function excerpt(value: unknown, limit = 80): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return clip(
    clip(text ?? '', limit * 4)
      .replace(/\s+/g, ' ')
      .trim(),
    limit,
  );
}

/**
 * A message split after its first line. The other lines (a child's exit code and stderr) go behind
 * a disclosure, so that a long message does not push the page away.
 */
export function splitMessage(message: string): { first: string; rest: Html | undefined } {
  const [first = '', ...lines] = message.split('\n');
  const rest =
    lines.length > 0
      ? html`<details><summary>Details</summary><pre>${lines.join('\n')}</pre></details>`
      : undefined;
  return { first, rest };
}
