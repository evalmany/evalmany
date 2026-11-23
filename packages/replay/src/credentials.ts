// What a cassette must not keep. A cassette is a file that people commit, so it must hold no
// credential: not in the value of a header that `matchHeaders` names, and not in the query of a URL.

/**
 * The key of the name of a header or a query parameter: in lower case, without `_` and `-`. So
 * `API-Key`, `apiKey` and `api_key` are one name.
 */
export function queryKey(name: string): string {
  return name.toLowerCase().replace(/[_-]/g, '');
}

/** A name that holds one of these words can hold a credential: `x-goog-api-key`, `client_secret`. */
const CREDENTIAL_WORDS = [
  'authorization',
  'cookie',
  'key',
  'password',
  'secret',
  'signature',
  'token',
];

/** Names that hold none of the words above and still hold a credential. */
const CREDENTIAL_NAMES = ['auth', 'sig'];

/**
 * True for the name of a header or a query parameter that can hold a credential: a name that holds
 * `authorization`, `cookie`, `key`, `password`, `secret`, `signature` or `token`, or that is `auth`
 * or `sig`. Case, `_` and `-` do not count, so `X-Goog-Api-Key`, `apiKey` and `Access_Token` all
 * match. A name that only looks like one of them (`sigma`, `author`) does not.
 */
export function isCredentialName(name: string): boolean {
  const key = queryKey(name);
  return CREDENTIAL_NAMES.includes(key) || CREDENTIAL_WORDS.some((word) => key.includes(word));
}

/** The value that a cassette keeps for a query parameter that the `redactQuery` option names. */
export const REDACTED = 'REDACTED';
