import { describeValue, misuseError } from '@trialkit/core/util';

/** An absent value as it is, since it holds no secret, and any other as `label`. */
export function describeRedacted(value: unknown, label: string): string {
  return value == null || value === '' ? describeValue(value) : label;
}

export function openaiBaseUrl(who: string, value: string): string {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  if (
    !url ||
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    !url.hostname ||
    url.username ||
    url.password ||
    /[?#]/u.test(url.href)
  )
    throw misuseError(
      `${who}: baseURL must be an HTTP(S) URL with a host and without credentials, query or fragment, got ${describeRedacted(value, 'a redacted URL')}`,
    );
  return url.href.replace(/\/+$/u, '');
}

export function checkOpenaiKey(who: string, apiKey: string): void {
  if (typeof apiKey !== 'string' || apiKey === '' || /[^!-~]/u.test(apiKey))
    throw misuseError(
      `${who}: apiKey must be a nonempty visible ASCII string, got ${describeRedacted(apiKey, 'a redacted value')}`,
    );
}
