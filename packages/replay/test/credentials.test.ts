import { describe, expect, it } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';
import { CHAT, numberedFetch } from './helpers.js';

// A cassette is a file that people commit, so no value of a credential may reach it. Each name below
// can hold a credential, whether an app sends it in a header or in the query of the URL.
const CREDENTIAL_NAMES = [
  'authorization',
  'Proxy-Authorization',
  'cookie',
  'x-api-key',
  'api-key',
  'API-Key',
  'apiKey',
  'api_key',
  'key',
  'x-goog-api-key',
  'x-amz-security-token',
  'x-auth-token',
  'ocp-apim-subscription-key',
  'token',
  'access_token',
  'Access-Token',
  'refresh_token',
  'client_secret',
  'x-client-secret',
  'secret',
  'password',
  'X-Password',
  'auth',
  'sig',
  'signature',
  'X-Amz-Signature',
];

// Names that only look like a credential: no header or query parameter of them is refused.
const ORDINARY_NAMES = [
  'api-version',
  'x-tenant',
  'x-request-id',
  'user-agent',
  'accept-language',
  'author',
  'sigma',
  'signal',
  'design',
  'page',
  'limit',
];

const SECRET = 'S3CR3T-VALUE';

describe.each(CREDENTIAL_NAMES)('the name %s', (name) => {
  it('is refused by matchHeaders, and a header of it that the app sends is not in the cassette', async () => {
    const message = `matchHeaders must not name a header that holds a credential, got "${name}"`;
    expect(() => replayFetch([], { matchHeaders: [name] })).toThrow(`replayFetch: ${message}`);
    expect(() => recordingFetch(numberedFetch(), [], { matchHeaders: [name] })).toThrow(
      `recordingFetch: ${message}`,
    );

    const cassette: Cassette = [];
    const real = numberedFetch();
    const record = recordingFetch(real, cassette, { matchHeaders: ['x-tenant'] });
    await (await record(CHAT, { headers: { [name]: SECRET, 'x-tenant': 'one' } })).text();
    await record.close();

    // The call carries the value to the server, and the cassette has the other header only.
    expect(real.calls[0]?.headers[name.toLowerCase()]).toBe(SECRET);
    expect(cassette[0]?.request.headers).toEqual({ 'x-tenant': 'one' });
    expect(JSON.stringify(cassette)).not.toContain(SECRET);
  });

  it('is refused in the query before the call, and the cassette has REDACTED when redactQuery names it', async () => {
    const url = `${CHAT}?${name}=${SECRET}&page=1`;
    const real = numberedFetch();

    const recorded = recordingFetch(real, [])(url);
    const replayed = replayFetch([])(url);

    await expect(recorded).rejects.toThrow(
      `recordingFetch: the request URL has the query parameter "${name}"`,
    );
    await expect(replayed).rejects.toThrow(
      `replayFetch: the request URL has the query parameter "${name}"`,
    );
    await expect(recorded).rejects.not.toThrow(SECRET);
    expect(real.calls).toEqual([]);

    const cassette: Cassette = [];
    const record = recordingFetch(real, cassette, { redactQuery: [name] });
    await (await record(url)).text();
    await record.close();

    expect(real.calls[0]?.url).toContain(SECRET);
    expect(cassette[0]?.request.url).toContain('REDACTED');
    expect(JSON.stringify(cassette)).not.toContain(SECRET);
  });
});

describe.each(ORDINARY_NAMES)('the name %s', (name) => {
  it('is no credential: matchHeaders takes it, and a query parameter of it is recorded as it is', async () => {
    expect(() => replayFetch([], { matchHeaders: [name] })).not.toThrow();
    const real = numberedFetch();
    const cassette: Cassette = [];

    const record = recordingFetch(real, cassette, { matchHeaders: [name] });
    const response = await record(`${CHAT}?${name}=value`, {
      headers: { [name]: 'one' },
    });
    await response.text();
    await record.close();

    expect(cassette[0]?.request).toEqual({
      method: 'GET',
      url: `${CHAT}?${name}=value`,
      headers: { [name.toLowerCase()]: 'one' },
    });
  });
});
