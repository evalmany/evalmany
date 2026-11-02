// What a cassette must not keep. A cassette is a file that people commit, so it must hold no
// credential: not in the value of a header that `matchHeaders` names, and not in the query of a URL.

/** The request headers that hold a credential. The `matchHeaders` option cannot name them. */
export const CREDENTIAL_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'api-key',
  'cookie',
]);

/**
 * The key of the name of a query parameter: in lower case, without `_` and `-`. So `API-Key`,
 * `apiKey` and `api_key` are one name.
 */
export function queryKey(name: string): string {
  return name.toLowerCase().replace(/[_-]/g, '');
}

const CREDENTIAL_PARAMS: ReadonlySet<string> = new Set(
  ['key', 'api_key', 'token', 'access_token', 'sig'].map(queryKey),
);

/** True for a query parameter that can hold a credential. */
export function isCredentialParam(name: string): boolean {
  return CREDENTIAL_PARAMS.has(queryKey(name));
}

/** The value that a cassette keeps for a query parameter that the `redactQuery` option names. */
export const REDACTED = 'REDACTED';
