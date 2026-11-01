/** Characters that XML 1.0 forbids, including lone surrogates (the `u` flag matches code points). */
const FORBIDDEN = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;

const TEXT_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '\r': '&#13;',
};

const ATTRIBUTE_ESCAPES: Record<string, string> = {
  ...TEXT_ESCAPES,
  '"': '&quot;',
  "'": '&apos;',
  '\t': '&#9;',
  '\n': '&#10;',
};

/** Escapes element text. Drops the characters that XML 1.0 forbids. */
export function escapeText(value: string): string {
  return value.replace(FORBIDDEN, '').replace(/[&<>\r]/g, (char) => TEXT_ESCAPES[char] ?? char);
}

/** Escapes an attribute value. Tabs and newlines survive: parsers would turn them into spaces. */
export function escapeAttribute(value: string): string {
  return value
    .replace(FORBIDDEN, '')
    .replace(/[&<>"'\t\n\r]/g, (char) => ATTRIBUTE_ESCAPES[char] ?? char);
}

/** ` name="value"` for each defined value, in key order. */
export function attributes(values: Record<string, string | undefined>): string {
  return Object.entries(values)
    .flatMap(([name, value]) =>
      value === undefined ? [] : [` ${name}="${escapeAttribute(value)}"`],
    )
    .join('');
}

/** Milliseconds as seconds with three decimals. Exact: `toFixed` does not depend on the locale. */
export function seconds(ms: number): string {
  return (ms / 1000).toFixed(3);
}
