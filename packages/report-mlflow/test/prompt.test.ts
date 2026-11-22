import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { isInfrastructureError } from '@trialkit/core';
import { canonicalJson } from '@trialkit/core/util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Fetch } from '../src/client.js';
import { type LoadPromptOptions, loadPrompt, type Prompt } from '../src/index.js';
import { errorReply, type FakeOptions, fakeMlflow, promptVersion } from './fake-mlflow.js';
import { eventOf, host, recorder, runWith } from './helpers.js';

const BY_VERSION = '/api/2.0/mlflow/model-versions/get';
const BY_ALIAS = '/api/2.0/mlflow/registered-models/alias';

const MESSAGES = [
  { role: 'system', content: 'You classify tickets.' },
  { role: 'user', content: '{{ticket}}' },
];

/** A prompt with a text version, a longer one, and a chat version. */
const triage = {
  name: 'triage',
  versions: [
    promptVersion('Classify {{ticket}}.', 'first draft'),
    promptVersion('Classify the ticket {{ticket}} as billing, bug or other.'),
    promptVersion(MESSAGES),
  ],
  aliases: { production: 2, staging: 3 },
};

type By = { alias: string } | { version: number };

function setup(options: FakeOptions = {}) {
  const server = fakeMlflow({ models: [triage], ...options });
  // The tests pass options that the types refuse, on purpose.
  const load = (by: By, extra: object = {}) =>
    loadPrompt({ host, fetch: server.fetch, name: 'triage', ...by, ...extra } as LoadPromptOptions);
  return { server, load };
}

/** What the call rejected with. */
async function failure(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('the call did not reject');
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('loading a version by its number', () => {
  it('gives the template, the version and the URI, after one request', async () => {
    const { server, load } = setup();

    await expect(load({ version: 2 })).resolves.toEqual({
      template: 'Classify the ticket {{ticket}} as billing, bug or other.',
      version: 2,
      uri: 'prompts:/triage/2',
    });

    expect(server.calls).toHaveLength(1);
    expect(server.calls[0]).toMatchObject({
      method: 'GET',
      path: BY_VERSION,
      query: { name: 'triage', version: '2' },
    });
  });

  it('gives the template as it is: no placeholder is filled, and no space is trimmed', async () => {
    const text = '  You are {{ role }}.\n\t{{x}} \u00fc \u65e5\u672c\u8a9e \ud83d\ude00  \n';
    const { load } = setup({ models: [{ name: 'p', versions: [promptVersion(text)] }] });

    expect((await load({ version: 1 }, { name: 'p' })).template).toBe(text);
  });

  it('loads a prompt of an older MLflow, which has no type tag, as a text prompt', async () => {
    const tags = { 'mlflow.prompt.is_prompt': 'true', 'mlflow.prompt.text': 'Old {{x}}' };
    const { load } = setup({ models: [{ name: 'old', versions: [{ tags }] }] });

    await expect(load({ version: 1 }, { name: 'old' })).resolves.toEqual({
      template: 'Old {{x}}',
      version: 1,
      uri: 'prompts:/old/1',
    });
  });

  it('reads the prompt tag without regard to case, as the server does', async () => {
    const tags = { 'mlflow.prompt.is_prompt': 'True', 'mlflow.prompt.text': 'x' };
    const { load } = setup({ models: [{ name: 'p', versions: [{ tags }] }] });

    expect((await load({ version: 1 }, { name: 'p' })).template).toBe('x');
  });
});

describe('loading a version by an alias', () => {
  it('gives the version that the alias points to', async () => {
    const { server, load } = setup();

    await expect(load({ alias: 'production' })).resolves.toEqual({
      template: 'Classify the ticket {{ticket}} as billing, bug or other.',
      version: 2,
      uri: 'prompts:/triage/2',
    });

    expect(server.calls).toHaveLength(1);
    expect(server.calls[0]).toMatchObject({
      method: 'GET',
      path: BY_ALIAS,
      query: { name: 'triage', alias: 'production' },
    });
  });

  it('says which version it loaded when the alias moves: the version and the URI follow it', async () => {
    const { server, load } = setup();

    const before = await load({ alias: 'production' });
    server.models.get('triage')?.aliases.set('production', 1);
    const after = await load({ alias: 'production' });

    expect([before.version, before.uri]).toEqual([2, 'prompts:/triage/2']);
    expect([after.version, after.uri]).toEqual([1, 'prompts:/triage/1']);
    expect(after.template).toBe('Classify {{ticket}}.');
  });

  it('gives the highest version for the alias latest, which MLflow reserves', async () => {
    const { load } = setup();

    const prompt = await load({ alias: 'latest' });

    expect([prompt.version, prompt.uri]).toEqual([3, 'prompts:/triage/3']);
  });
});

describe('a chat prompt', () => {
  it('gives its template as a list of messages', async () => {
    const { load } = setup();

    const prompt = await load({ version: 3 });

    expect(prompt).toEqual({ template: MESSAGES, version: 3, uri: 'prompts:/triage/3' });
    expect(Array.isArray(prompt.template)).toBe(true);
  });

  it.each([
    ['an object', '{"role":"user"}'],
    ['a list of strings', '["hello"]'],
    ['a list that has a null', '[{"role":"user","content":"x"},null]'],
    ['text that is not JSON', 'not json'],
  ])('is refused when its template is %s', async (_what, text) => {
    const tags = {
      'mlflow.prompt.is_prompt': 'true',
      'mlflow.prompt.text': text,
      _mlflow_prompt_type: 'chat',
    };
    const { load } = setup({ models: [{ name: 'chat', versions: [{ tags }] }] });

    const error = await failure(load({ version: 1 }, { name: 'chat' }));

    expect(error.message).toBe(
      'mlflow: version 1 of "chat" is a chat prompt, but its template is not a list of messages',
    );
    expect(isInfrastructureError(error)).toBe(false);
  });
});

describe('the result', () => {
  it('is JSON, so that it can go in the config of a run', async () => {
    const { load } = setup();

    for (const prompt of [await load({ version: 2 }), await load({ version: 3 })]) {
      expect(JSON.parse(JSON.stringify(prompt))).toEqual(prompt);
      expect(JSON.parse(canonicalJson({ prompt }))).toEqual({ prompt });
      expect(Object.keys(prompt).sort()).toEqual(['template', 'uri', 'version']);
    }
  });

  it('has a text for a text prompt and a list of messages for a chat prompt', async () => {
    const { load } = setup();

    const text: Prompt = await load({ version: 1 });
    const chat: Prompt = await load({ version: 3 });

    expect(typeof text.template).toBe('string');
    expect(Array.isArray(chat.template)).toBe(true);
  });

  // The README says: put the result in the config of a run, and the run records which prompt it ran.
  it.each([
    ['a text prompt, by its alias', { alias: 'production' }, 2],
    ['a chat prompt, by its number', { version: 3 }, 3],
  ] as const)(
    'goes in the config of a run, which records it with the hash of the config: %s',
    async (_what, by, version) => {
      const { load } = setup();
      const prompt = await load(by);
      const reporter = recorder();

      await runWith(reporter, undefined, { config: { prompt } });

      const started = eventOf(reporter.events, 'RunStarted');
      expect(started.config).toEqual({ prompt });
      expect(started.config).toMatchObject({
        prompt: { version, uri: `prompts:/triage/${version}` },
      });
      const hash = createHash('sha256').update(canonicalJson({ prompt }), 'utf8').digest('hex');
      expect(started.configHash).toBe(`sha256:${hash}`);
    },
  );
});

describe('a name that is no prompt', () => {
  it.each([
    ['a model that has no tags', { name: 'm', versions: [{}] }],
    ['a model that has other tags', { name: 'm', versions: [{ tags: { team: 'search' } }] }],
    [
      'a version that is marked as no prompt',
      {
        name: 'm',
        versions: [{ tags: { 'mlflow.prompt.is_prompt': 'false', 'mlflow.prompt.text': 'x' } }],
      },
    ],
  ])('is refused: %s', async (_what, model) => {
    const { load } = setup({ models: [model] });

    const error = await failure(load({ version: 1 }, { name: 'm' }));

    expect(error.message).toBe('mlflow: "m" is registered as a model, not as a prompt');
    // A wrong name is a mistake of the caller, not a problem of the server.
    expect(isInfrastructureError(error)).toBe(false);
  });

  it('is refused for an alias too', async () => {
    const model = { name: 'm', versions: [{}], aliases: { champion: 1 } };
    const { load } = setup({ models: [model] });

    const error = await failure(load({ alias: 'champion' }, { name: 'm' }));

    expect(error.message).toBe('mlflow: "m" is registered as a model, not as a prompt');
  });

  it('is refused when its version has no template', async () => {
    const tags = { 'mlflow.prompt.is_prompt': 'true' };
    const { load } = setup({ models: [{ name: 'empty', versions: [{ tags }] }] });

    const error = await failure(load({ version: 1 }, { name: 'empty' }));

    expect(error.message).toBe(
      'mlflow: version 1 of "empty" has no template (no tag mlflow.prompt.text)',
    );
    expect(isInfrastructureError(error)).toBe(false);
  });
});

/** The status and the code of the server are in the message only: the error has no field for them. */
function expectNoStatusFields(error: Error): void {
  expect(error).not.toHaveProperty('status');
  expect(error).not.toHaveProperty('errorCode');
}

describe('a server that says no', () => {
  it('is an infrastructure error with the status, for a version that does not exist', async () => {
    const { load } = setup();

    const error = await failure(load({ version: 9 }));

    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toMatch(
      /^mlflow: GET \/api\/2\.0\/mlflow\/model-versions\/get\?name=triage&version=9 returned 404: /,
    );
    expect(error.message).toContain('Model Version (name=triage, version=9) not found');
    expectNoStatusFields(error);
  });

  it('answers an alias that does not exist with 400, as the real server does', async () => {
    const { load } = setup();

    const error = await failure(load({ alias: 'beta' }));

    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toContain('returned 400: ');
    expect(error.message).toContain('INVALID_PARAMETER_VALUE');
    expect(error.message).toContain('Registered model alias beta not found.');
    expectNoStatusFields(error);
  });

  it('answers a prompt that does not exist with 404', async () => {
    const { load } = setup();

    const error = await failure(load({ alias: 'production' }, { name: 'nope' }));

    expect(error.message).toContain('returned 404: ');
    expect(error.message).toContain('RESOURCE_DOES_NOT_EXIST');
    expect(error.message).toContain('Registered Model with name=nope not found');
    expectNoStatusFields(error);
  });

  it('refuses a name that has a slash: the name is one parameter, not a path', async () => {
    const { server, load } = setup();

    const error = await failure(load({ version: 1 }, { name: 'team/triage' }));

    expect(error.message).toContain('returned 400: ');
    expect(error.message).toContain("Names cannot contain '/' or ':'");
    expectNoStatusFields(error);
    expect(server.calls.map(({ query: { name } }) => name)).toEqual(['team/triage']);
  });

  it('is not retried when it fails with 500', async () => {
    const { server, load } = setup({ intercept: () => errorReply('INTERNAL_ERROR', 'later') });

    const error = await failure(load({ version: 1 }));

    expect(error.message).toContain('returned 500: ');
    expectNoStatusFields(error);
    expect(server.calls).toHaveLength(1);
  });

  it('is an infrastructure error when fetch throws, with the error as the cause', async () => {
    const cause = new TypeError('fetch failed');

    const error = await failure(
      loadPrompt({ host, name: 'triage', version: 1, fetch: () => Promise.reject(cause) }),
    );

    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toBe(
      `mlflow: GET ${BY_VERSION}?name=triage&version=1 failed: fetch failed`,
    );
    expect(error.cause).toBe(cause);
  });

  it('is an infrastructure error when the reply is not JSON, for example the page of a proxy', async () => {
    const { load } = setup({ intercept: () => new Response('<html>Login</html>') });

    const error = await failure(load({ version: 1 }));

    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toBe(
      `mlflow: GET ${BY_VERSION}?name=triage&version=1 replied with text that is not JSON: <html>Login</html>`,
    );
  });

  it.each([
    ['no model version', {}, 'has no "model_version.version"'],
    ['a model version without a number', { model_version: {} }, 'has no "model_version.version"'],
    [
      'a version that is not text',
      { model_version: { version: 2 } },
      'has no "model_version.version"',
    ],
    [
      'a version that is no number',
      { model_version: { version: 'v2' } },
      'has the version "v2", which is no version number',
    ],
    [
      'a version of 0',
      { model_version: { version: '0' } },
      'has the version "0", which is no version number',
    ],
    [
      'a version with a zero in front',
      { model_version: { version: '02' } },
      'has the version "02", which is no version number',
    ],
    [
      'a version that a number cannot hold exactly',
      { model_version: { version: '9007199254740993' } },
      'has the version "9007199254740993", which is no version number',
    ],
  ])('is an infrastructure error when the reply has %s', async (_what, reply, text) => {
    const { load } = setup({ intercept: () => Response.json(reply) });

    const error = await failure(load({ version: 2 }));

    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toBe(
      `mlflow: the reply of GET ${BY_VERSION}?name=triage&version=2 ${text}`,
    );
  });

  it('reads the tags that it can use and leaves out the others', async () => {
    const reply = {
      model_version: {
        version: '4',
        tags: [
          { key: 'mlflow.prompt.is_prompt', value: 'true' },
          { key: 'mlflow.prompt.text' },
          { key: 'mlflow.prompt.text', value: 'second' },
          'junk',
          { value: 'no key' },
        ],
      },
    };
    const { load } = setup({ intercept: () => Response.json(reply) });

    await expect(load({ version: 4 })).resolves.toEqual({
      template: 'second',
      version: 4,
      uri: 'prompts:/triage/4',
    });
  });

  it('does not find a prompt in a reply whose tags are no list', async () => {
    const reply = { model_version: { version: '4', tags: 'oops' } };
    const { load } = setup({ intercept: () => Response.json(reply) });

    const error = await failure(load({ version: 4 }));

    expect(error.message).toBe('mlflow: "triage" is registered as a model, not as a prompt');
  });
});

describe('the request', () => {
  it('sends the token as a bearer token, and asks a token function for each request', async () => {
    const server = fakeMlflow({ models: [triage], token: 'secret' });
    const token = vi.fn(async () => 'secret');
    const base = { host, fetch: server.fetch, name: 'triage', token };

    await loadPrompt({ ...base, version: 1 });
    await loadPrompt({ ...base, alias: 'staging' });
    await loadPrompt({ ...base, token: 'secret', alias: 'staging' });

    expect(server.calls.map(({ headers: { authorization } }) => authorization)).toEqual([
      'Bearer secret',
      'Bearer secret',
      'Bearer secret',
    ]);
    expect(token).toHaveBeenCalledTimes(2);
  });

  describe('the token in an error', () => {
    const TOKEN = 'xxxx-redact-me-xxxx';
    const PATH = `${BY_VERSION}?name=triage&version=1`;

    const load = (fetch: Fetch, token: LoadPromptOptions['token'] = TOKEN) =>
      loadPrompt({ host, name: 'triage', version: 1, token, fetch });

    /** Every text that a log can print for the error, with its causes. */
    const printed = (error: Error) => [error.message, String(error), inspect(error, { depth: 8 })];

    it('is replaced in the body of a failed reply, and in the error code', async () => {
      const body = JSON.stringify({ error_code: `BAD_${TOKEN}`, message: `echo Bearer ${TOKEN}` });

      const error = await failure(load(async () => new Response(body, { status: 500 })));

      expect(error.message).toBe(
        `mlflow: GET ${PATH} returned 500: {"error_code":"BAD_[redacted]","message":"echo Bearer [redacted]"}`,
      );
      for (const text of printed(error)) expect(text).not.toContain(TOKEN);
    });

    it('is not shown when a token function returns an object that holds it', async () => {
      const server = fakeMlflow({ models: [triage] });
      const token = (() => ({ access_token: TOKEN })) as unknown as () => string;

      const error = await failure(load(server.fetch, token));

      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toBe('mlflow: the token must be a non-empty string, got an object');
      for (const text of printed(error)) expect(text).not.toContain(TOKEN);
      expect(server.calls).toEqual([]);
    });

    it('is replaced in a fetch error and in its causes, which are copies that keep the texts', async () => {
      const original = Object.assign(
        new TypeError(`fetch failed for Bearer ${TOKEN}`, {
          cause: new Error(`connect ECONNREFUSED, header Bearer ${TOKEN}`),
        }),
        { request: { headers: { authorization: `Bearer ${TOKEN}` } } },
      );

      const error = await failure(load(() => Promise.reject(original)));

      expect(isInfrastructureError(error)).toBe(true);
      expect(error.message).toBe(`mlflow: GET ${PATH} failed: fetch failed for Bearer [redacted]`);
      expect(error.cause).not.toBe(original);
      expect(error.cause).toMatchObject({
        message: 'fetch failed for Bearer [redacted]',
        cause: { message: 'connect ECONNREFUSED, header Bearer [redacted]' },
      });
      for (const text of printed(error)) expect(text).not.toContain(TOKEN);
    });

    it('is replaced in a reply that is not JSON, before the text is cut', async () => {
      const text = `${'x'.repeat(290)}${TOKEN}`;

      const error = await failure(load(async () => new Response(text)));

      expect(error.message).toBe(
        `mlflow: GET ${PATH} replied with text that is not JSON: ${'x'.repeat(290)}[redacted]`,
      );
      for (const shown of printed(error)) expect(shown).not.toContain('redact-me');
    });

    it('is replaced in the text of a valid reply that the client refuses', async () => {
      const body = JSON.stringify({ model_version: { version: `v${TOKEN}`, tags: [] } });

      const error = await failure(load(async () => new Response(body)));

      expect(error.message).toBe(
        `mlflow: the reply of GET ${PATH} has the version "v[redacted]", which is no version number`,
      );
      for (const text of printed(error)) expect(text).not.toContain(TOKEN);
    });

    it('is the value that the token function gave for that request', async () => {
      let calls = 0;
      const token = () => `renewed-${++calls}`;
      const echo: Fetch = async (_url, { headers: { authorization } }) =>
        new Response(`you sent ${authorization}`, { status: 502 });

      const first = await failure(load(echo, token));
      const second = await failure(load(echo, token));

      expect(first.message).toBe(`mlflow: GET ${PATH} returned 502: you sent Bearer [redacted]`);
      expect(second.message).toBe(`mlflow: GET ${PATH} returned 502: you sent Bearer [redacted]`);
    });
  });

  it('sends no Authorization header without a token, and the server then says 401', async () => {
    const server = fakeMlflow({ models: [triage], token: 'secret' });

    const error = await failure(
      loadPrompt({ host, fetch: server.fetch, name: 'triage', version: 1 }),
    );

    expect(server.calls[0]?.headers).not.toHaveProperty('authorization');
    expect(error.message).toContain('returned 401: ');
    expect(error.message).not.toContain('secret');
  });

  it('refuses a token function that returns an empty string, before any request', async () => {
    const server = fakeMlflow({ models: [triage] });

    const error = await failure(
      loadPrompt({ host, fetch: server.fetch, name: 'triage', version: 1, token: () => '' }),
    );

    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe('mlflow: the token must be a non-empty string, got a blank string');
    expect(server.calls).toEqual([]);
  });

  it('goes to a server behind a path, and ignores the slash at the end of the host', async () => {
    const server = fakeMlflow({ models: [triage], prefix: '/mlflow' });

    await loadPrompt({ host: `${host}/mlflow/`, fetch: server.fetch, name: 'triage', version: 1 });

    expect(server.calls.map((call) => call.url)).toEqual([
      `${host}/mlflow${BY_VERSION}?name=triage&version=1`,
    ]);
  });

  it('encodes the name and the alias, and the server reads them back as they are', async () => {
    const name = 'my prompt&v=2#1+\u00e9%41';
    const alias = 'prod-\u00e9_1';
    const server = fakeMlflow({
      models: [{ name, versions: [promptVersion('x')], aliases: { [alias]: 1 } }],
    });
    const base = { host, fetch: server.fetch, name };

    const byVersion = await loadPrompt({ ...base, version: 1 });
    const byAlias = await loadPrompt({ ...base, alias });

    expect(server.calls.map((call) => call.query)).toEqual([
      { name, version: '1' },
      { name, alias },
    ]);
    expect(byVersion).toEqual(byAlias);
    expect(byVersion.uri).toBe(`prompts:/${name}/1`);
  });

  it("writes the URL as the Python package does: it leaves !*'()~ as they are and codes the rest", async () => {
    const seen: string[] = [];
    const fetch = async (url: string) => {
      seen.push(url);
      return new Response('{}', { status: 404 });
    };

    await failure(loadPrompt({ host, name: "a!b*c'd(e)f~g h", alias: 'x-y_z', fetch }));

    expect(seen).toEqual([`${host}${BY_ALIAS}?name=a!b*c'd(e)f~g%20h&alias=x-y_z`]);
  });

  it('uses the global fetch when it has no fetch option, and an explicit undefined means no option', async () => {
    const server = fakeMlflow({ models: [triage] });
    vi.stubGlobal('fetch', server.fetch);

    const options = {
      host,
      name: 'triage',
      version: 1,
      token: undefined,
      requestTimeoutMs: undefined,
      fetch: undefined,
    };

    await expect(loadPrompt(options as unknown as LoadPromptOptions)).resolves.toMatchObject({
      version: 1,
    });
    expect(server.calls).toHaveLength(1);
  });

  // The next test is about a real timer, so it waits for 20 ms.
  it('stops waiting for a server that does not answer, after requestTimeoutMs', async () => {
    const error = await failure(
      loadPrompt({
        host,
        name: 'triage',
        version: 1,
        requestTimeoutMs: 20,
        fetch: () => new Promise<never>(() => undefined),
      }),
    );

    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toBe(
      `mlflow: GET ${BY_VERSION}?name=triage&version=1 failed: no reply within 20 ms`,
    );
  });
});

describe('the options', () => {
  const valid = { host, name: 'triage', version: 1 };
  // The tests pass options that the types refuse, on purpose.
  const bad = (options: object) => loadPrompt(options as LoadPromptOptions);

  it.each<[string, object, RegExp]>([
    [
      'neither alias nor version',
      { host, name: 'triage' },
      /^loadPrompt needs exactly one of \{ alias \} or \{ version \}$/,
    ],
    [
      'both alias and version',
      { ...valid, alias: 'production' },
      /^loadPrompt needs exactly one of/,
    ],
    ['no name', { host, version: 1 }, /^loadPrompt: name must be a non-empty string, got /],
    ['an empty name', { ...valid, name: '' }, /name must be a non-empty string, got ""/],
    ['a blank name', { ...valid, name: '  ' }, /name must be a non-empty string/],
    ['a number as the name', { ...valid, name: 7 }, /name must be a non-empty string, got 7/],
    [
      'an empty alias',
      { host, name: 'triage', alias: '' },
      /alias must be a non-empty string, got ""/,
    ],
    [
      'a number as the alias',
      { host, name: 'triage', alias: 3 },
      /alias must be a non-empty string, got 3/,
    ],
    [
      'no host',
      { name: 'triage', version: 1 },
      /^loadPrompt: host must be the http\(s\) URL of the server/,
    ],
    [
      'a host that is not http',
      { ...valid, host: 'ftp://mlflow.test' },
      /host must be the http\(s\) URL/,
    ],
    ['a host with a query', { ...valid, host: `${host}/?o=1` }, /host must be the http\(s\) URL/],
    [
      'a host with a password',
      { ...valid, host: 'https://user:secret@mlflow.test' },
      /host must be.*, got a URL with a user name or password/,
    ],
    [
      'an empty token',
      { ...valid, token: '' },
      /token must be a non-empty string or a function, got a blank string/,
    ],
    [
      'a fetch that is no function',
      { ...valid, fetch: 'nope' },
      /fetch must be a function, got "nope"/,
    ],
  ])('refuse %s with a TypeError, before any request', async (_what, options, message) => {
    const server = fakeMlflow({ models: [triage] });
    const given = { fetch: server.fetch, ...options };

    await expect(bad(given)).rejects.toThrow(TypeError);
    await expect(bad(given)).rejects.toThrow(message);
    expect(server.calls).toEqual([]);
  });

  it.each([
    ['zero', 0],
    ['a negative number', -3],
    ['a fraction', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['a number that is not exact', 2 ** 53],
    ['text', '2'],
    ['null', null],
  ])(
    'refuse a version that is %s with a RangeError, before any request',
    async (_what, version) => {
      const server = fakeMlflow({ models: [triage] });
      const given = { host, name: 'triage', fetch: server.fetch, version };

      await expect(bad(given)).rejects.toThrow(RangeError);
      await expect(bad(given)).rejects.toThrow(
        /^loadPrompt: version must be an integer from 1, got /,
      );
      expect(server.calls).toEqual([]);
    },
  );

  it.each([
    ['zero', 0],
    ['a fraction', 1.5],
    ['more than a timer takes', 2 ** 31],
    ['NaN', Number.NaN],
    ['text', '5'],
  ])('refuse a requestTimeoutMs that is %s with a RangeError', async (_what, requestTimeoutMs) => {
    await expect(bad({ ...valid, requestTimeoutMs })).rejects.toThrow(RangeError);
    await expect(bad({ ...valid, requestTimeoutMs })).rejects.toThrow(
      /^loadPrompt: requestTimeoutMs must be an integer from 1 to 2147483647, got /,
    );
  });

  it('accept a version of 1 and the highest integer that a number holds exactly', async () => {
    const versions = [{ tags: promptVersion('x').tags }];
    const server = fakeMlflow({ models: [{ name: 'triage', versions }] });
    const fetch = server.fetch;

    await expect(loadPrompt({ ...valid, fetch })).resolves.toMatchObject({ version: 1 });
    // The server has no such version: the call got as far as the request.
    const error = await failure(loadPrompt({ ...valid, fetch, version: Number.MAX_SAFE_INTEGER }));
    expect(error.message).toContain('returned 404: ');
  });

  it('accept a requestTimeoutMs of 2147483647, the longest that a timer takes', async () => {
    const server = fakeMlflow({ models: [triage] });

    await expect(
      loadPrompt({ ...valid, fetch: server.fetch, requestTimeoutMs: 2 ** 31 - 1 }),
    ).resolves.toMatchObject({ version: 1 });
  });

  it('accept a requestTimeoutMs of 1, which a server that does not answer always exceeds', async () => {
    const silent = () => new Promise<never>(() => undefined);

    const error = await failure(loadPrompt({ ...valid, fetch: silent, requestTimeoutMs: 1 }));

    expect(error.message).toBe(
      `mlflow: GET ${BY_VERSION}?name=triage&version=1 failed: no reply within 1 ms`,
    );
  });

  it('describe a value that cannot be turned into text, and still reject with a TypeError', async () => {
    const noPrototype = Object.create(null) as object;

    await expect(bad({ ...valid, name: noPrototype })).rejects.toThrow(
      /name must be a non-empty string/,
    );
    await expect(bad({ host, name: 'triage', alias: 10n })).rejects.toThrow(
      /alias must be a non-empty string/,
    );
    await expect(bad(undefined as unknown as object)).rejects.toThrow(
      'loadPrompt: options must be an object, got undefined',
    );
  });

  it('refuse a runtime without a global fetch, unless the fetch option is given', async () => {
    vi.stubGlobal('fetch', undefined);

    await expect(bad(valid)).rejects.toThrow(
      /this runtime has no global fetch; give the fetch option/,
    );
    const server = fakeMlflow({ models: [triage] });
    await expect(bad({ ...valid, fetch: server.fetch })).resolves.toMatchObject({ version: 1 });
  });

  it('take exactly one of alias and version at compile time', async () => {
    // `tsc` checks these lines: a line that does not fail needs no @ts-expect-error.
    // @ts-expect-error both
    const both: LoadPromptOptions = { host, name: 'triage', alias: 'production', version: 2 };
    // @ts-expect-error neither
    const neither: LoadPromptOptions = { host, name: 'triage' };
    // @ts-expect-error no name
    const nameless: LoadPromptOptions = { host, version: 2 };
    const byAlias: LoadPromptOptions = { host, name: 'triage', alias: 'production' };
    const byVersion: LoadPromptOptions = { host, name: 'triage', version: 2 };
    // The global `fetch` has the type of the option, so that `fetch` needs no wrapper.
    const withGlobalFetch: LoadPromptOptions = { host, name: 'triage', version: 2, fetch };

    await expect(bad(both)).rejects.toThrow(/needs exactly one/);
    await expect(bad(neither)).rejects.toThrow(/needs exactly one/);
    await expect(bad(nameless)).rejects.toThrow(/name must be a non-empty string/);
    const server = fakeMlflow({ models: [triage] });
    for (const options of [byAlias, byVersion, withGlobalFetch]) {
      await expect(loadPrompt({ ...options, fetch: server.fetch })).resolves.toMatchObject({
        uri: expect.stringMatching(/^prompts:\/triage\/\d+$/),
      });
    }
  });
});

describe('the fake registry', () => {
  // The tests above rely on its checks, which are those of the real server (`handlers.py`,
  // `validation.py` and `sqlalchemy_store.py` of MLflow 3.17.2, which also answered the shape of
  // the replies in a manual run). Here they are asked directly.
  const ask = async (path: string, models: NonNullable<FakeOptions['models']> = [triage]) => {
    const server = fakeMlflow({ models });
    const init = {
      method: 'GET',
      headers: {},
      signal: new AbortController().signal,
      redirect: 'manual',
    } as const;
    const reply = await server.fetch(`${host}${path}`, init);
    return {
      status: reply.status,
      body: JSON.parse(await reply.text()) as Record<string, unknown>,
    };
  };

  it.each([
    [
      'no name',
      `${BY_VERSION}?version=1`,
      400,
      'INVALID_PARAMETER_VALUE',
      "Missing value for required parameter 'name'.",
    ],
    [
      'no version',
      `${BY_VERSION}?name=triage`,
      400,
      'INVALID_PARAMETER_VALUE',
      "Missing value for required parameter 'version'.",
    ],
    [
      'an empty version',
      `${BY_VERSION}?name=triage&version=`,
      400,
      'INVALID_PARAMETER_VALUE',
      "Missing value for required parameter 'version'.",
    ],
    [
      'a version that is no integer',
      `${BY_VERSION}?name=triage&version=v1`,
      400,
      'INVALID_PARAMETER_VALUE',
      "Parameter 'version' must be an integer, got 'v1'.",
    ],
    [
      'a version that does not exist',
      `${BY_VERSION}?name=triage&version=4`,
      404,
      'RESOURCE_DOES_NOT_EXIST',
      'Model Version (name=triage, version=4) not found',
    ],
    [
      'a model that does not exist',
      `${BY_VERSION}?name=nope&version=1`,
      404,
      'RESOURCE_DOES_NOT_EXIST',
      'Model Version (name=nope, version=1) not found',
    ],
    [
      'a name with a colon',
      `${BY_VERSION}?name=a%3Ab&version=1`,
      400,
      'INVALID_PARAMETER_VALUE',
      "Invalid model name 'a:b'. Names cannot contain '/' or ':'.",
    ],
    [
      'no alias',
      `${BY_ALIAS}?name=triage`,
      400,
      'INVALID_PARAMETER_VALUE',
      "Missing value for required parameter 'alias'.",
    ],
    [
      'an alias with a slash',
      `${BY_ALIAS}?name=triage&alias=a%2Fb`,
      400,
      'INVALID_PARAMETER_VALUE',
      "Invalid alias name: 'a/b'.",
    ],
    [
      'an alias that does not exist',
      `${BY_ALIAS}?name=triage&alias=beta`,
      400,
      'INVALID_PARAMETER_VALUE',
      'Registered model alias beta not found.',
    ],
    [
      'an alias of a model that does not exist',
      `${BY_ALIAS}?name=nope&alias=production`,
      404,
      'RESOURCE_DOES_NOT_EXIST',
      'Registered Model with name=nope not found',
    ],
    [
      'the alias latest of a model that does not exist',
      `${BY_ALIAS}?name=nope&alias=latest`,
      404,
      'RESOURCE_DOES_NOT_EXIST',
      'Registered Model with name=nope not found',
    ],
  ])('refuses %s', async (_what, path, status, code, message) => {
    const { status: got, body } = await ask(path);
    const { error_code: errorCode, message: reply } = body;

    expect([got, errorCode]).toEqual([status, code]);
    expect(reply).toContain(message);
  });

  it('writes a version as the real server does: the number as text, and no empty list', async () => {
    const { status, body } = await ask(`${BY_VERSION}?name=triage&version=1`);

    expect(status).toBe(200);
    expect(body).toEqual({
      model_version: {
        name: 'triage',
        version: '1',
        creation_timestamp: 1_730_000_000_000,
        last_updated_timestamp: 1_730_000_000_000,
        current_stage: 'None',
        description: 'first draft',
        source: 'dummy-source',
        run_id: '',
        status: 'READY',
        tags: [
          { key: 'mlflow.prompt.is_prompt', value: 'true' },
          { key: 'mlflow.prompt.text', value: 'Classify {{ticket}}.' },
          { key: '_mlflow_prompt_type', value: 'text' },
        ],
        run_link: '',
      },
    });
  });

  it('writes a model version that has no tags and no description without a list of tags', async () => {
    const { body } = await ask(`${BY_VERSION}?name=m&version=1`, [{ name: 'm', versions: [{}] }]);
    const { model_version } = body;

    expect(model_version).toEqual({
      name: 'm',
      version: '1',
      creation_timestamp: 1_730_000_000_000,
      last_updated_timestamp: 1_730_000_000_000,
      current_stage: 'None',
      description: '',
      source: 's3://bucket/model',
      run_id: '',
      status: 'READY',
      run_link: '',
    });
  });

  it('lists the aliases of a version', async () => {
    const { body } = await ask(`${BY_ALIAS}?name=triage&alias=production`);
    const { model_version } = body;

    expect(model_version).toMatchObject({ version: '2', aliases: ['production'] });
  });
});
