import { describeValue, misuseError } from '@evalmany/core/util';

/** An absent value as it is, since it holds no secret, and any other as `label`. */
export function describeRedacted(value: unknown, label: string): string {
  return value == null || value === '' ? describeValue(value) : label;
}

export function normalizedOpenaiBaseUrl(value: string): string | undefined {
  const base = typeof value === 'string' ? value.trim().replace(/[\t\n\r]/gu, '') : '';
  const url = URL.parse(base);
  if (
    !url ||
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    !url.hostname ||
    url.username ||
    url.password ||
    // WHATWG URL drops a userinfo delimiter when both credentials are empty.
    /^[^:]*:[/\\]*:?@/u.test(base) ||
    /[?#]/u.test(url.href)
  )
    return undefined;
  return url.href.replace(/\/+$/u, '');
}

export function openaiBaseUrl(who: string, value: string): string {
  const base = normalizedOpenaiBaseUrl(value);
  if (base !== undefined) return base;
  throw misuseError(
    `${who}: baseURL must be an HTTP(S) URL with a host and without credentials, query or fragment, got ${describeRedacted(value, 'a redacted URL')}`,
  );
}

export function checkOpenaiKey(who: string, apiKey: string): void {
  if (typeof apiKey !== 'string' || apiKey === '' || /[^!-~]/u.test(apiKey))
    throw misuseError(
      `${who}: apiKey must be a nonempty visible ASCII string, got ${describeRedacted(apiKey, 'a redacted value')}`,
    );
}
