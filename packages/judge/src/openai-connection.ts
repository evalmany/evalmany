import { describeValue, misuseError } from '@trialkit/core/util';

/** An absent value as it is, since it holds no secret, and any other as `label`. */
export function describeRedacted(value: unknown, label: string): string {
  return value == null || value === '' ? describeValue(value) : label;
}

export function openaiBaseUrl(who: string, value: string): string {
  return parseOpenaiBaseUrl(who, value, 'baseURL').href.replace(/\/+$/u, '');
}

export function parseOpenaiBaseUrl(who: string, value: string, option: string): URL {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  if (
    !url ||
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    !url.hostname ||
    url.username ||
    url.password ||
    // WHATWG URL drops a userinfo delimiter when both credentials are empty.
    /^[^:]*:[/\\]*:?@/u.test(value.replace(/[\t\n\r]/gu, '')) ||
    /[?#]/u.test(url.href)
  )
    throw misuseError(
      `${who}: ${option} must be an HTTP(S) URL with a host and without credentials, query or fragment, got ${describeRedacted(value, 'a redacted URL')}`,
    );
  return url;
}

export function checkOpenaiKey(who: string, apiKey: string): void {
  if (typeof apiKey !== 'string' || apiKey === '' || /[^!-~]/u.test(apiKey))
    throw misuseError(
      `${who}: apiKey must be a nonempty visible ASCII string, got ${describeRedacted(apiKey, 'a redacted value')}`,
    );
}
