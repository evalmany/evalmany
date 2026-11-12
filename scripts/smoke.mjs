// Loads the built @trialkit/core, @trialkit/core/node, @trialkit/core/util, @trialkit/core/adapter
// and @trialkit/core/otel through `import` and through `require`. With each, it runs an eval that
// writes JSON Lines with jsonlFile and reads the file back with readRuns, calls the util functions,
// runs the tests and the closing call of a suite from createSuite (the part of a runner adapter
// that does not depend on the runner), and runs an eval whose task never answers, which
// trialTimeoutMs must end in `error`. It does the same with the other packages that run in every
// runtime: it runs the scorers and the judges in an eval, a model adapter, a record and a replay
// of a call, and loads the MLflow reporter. `pnpm smoke` runs this file in Node.js, and also in Bun
// and Deno, each as a plain script with no test runner that keeps the process alive. A runtime
// that is not installed is skipped, except in CI (the variable `CI`), where it fails the check.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInOtherRuntimes } from './smoke-runtimes.mjs';

const requireModule = createRequire(import.meta.url);
const loaders = {
  import: async () => ({
    ...(await import('@trialkit/core')),
    ...(await import('@trialkit/core/node')),
    ...(await import('@trialkit/core/util')),
    ...(await import('@trialkit/core/adapter')),
    ...(await import('@trialkit/core/otel')),
  }),
  require: () => ({
    ...requireModule('@trialkit/core'),
    ...requireModule('@trialkit/core/node'),
    ...requireModule('@trialkit/core/util'),
    ...requireModule('@trialkit/core/adapter'),
    ...requireModule('@trialkit/core/otel'),
  }),
};
// The runtime-neutral packages besides core that the root package depends on. The others need a
// runner (the adapters), the file system (report-junit, cli), or a peer that the root does not
// install (the ai-sdk subpath of judge, report-otel).
const packageLoaders = {
  import: async () => ({
    scorers: await import('@trialkit/scorers'),
    judge: await import('@trialkit/judge'),
    openai: await import('@trialkit/judge/openai'),
    generate: await import('@trialkit/judge/generate'),
    replay: { ...(await import('@trialkit/replay')), ...(await import('@trialkit/replay/node')) },
    mlflow: {
      ...(await import('@trialkit/report-mlflow')),
      ...(await import('@trialkit/report-mlflow/node')),
    },
  }),
  require: () => ({
    scorers: requireModule('@trialkit/scorers'),
    judge: requireModule('@trialkit/judge'),
    openai: requireModule('@trialkit/judge/openai'),
    generate: requireModule('@trialkit/judge/generate'),
    replay: { ...requireModule('@trialkit/replay'), ...requireModule('@trialkit/replay/node') },
    mlflow: {
      ...requireModule('@trialkit/report-mlflow'),
      ...requireModule('@trialkit/report-mlflow/node'),
    },
  }),
};
// The version is in the log of each leg of CI, which installs an exact version of each runtime.
const { runtime, version } = runningRuntime();

function runningRuntime() {
  if (globalThis.Deno) return { runtime: 'deno', version: globalThis.Deno.version.deno };
  if (globalThis.Bun) return { runtime: 'bun', version: globalThis.Bun.version };
  return { runtime: 'node', version: process.versions.node };
}

/**
 * Runs every check through `import` and through `require`, and from Node.js in Bun and Deno.
 * When a trial timer does not keep the process alive, Node.js exits while an eval waits for it.
 * The exit code 1 until the end makes that a failure, and the exit handler names the check that
 * did not end.
 */
async function main() {
  let running;
  process.exitCode = 1;
  process.on('exit', () => {
    if (running) console.log(`✗ ${running}: the process exited before the check ended`);
  });
  for (const [how, load] of Object.entries(loaders)) {
    const trialkit = await load();
    const packages = await packageLoaders[how]();
    running = `${runtime} ${how}`;
    await writesJsonLines(trialkit, running);
    await usesUtil(trialkit, running);
    await importsOtel(trialkit, running);
    await runsSuite(trialkit, running);
    await timesOutHungTask(trialkit, running);
    await runsScorersAndJudges(trialkit, packages, running);
    await runsModelAdapter(packages, running);
    await generatesCases(packages, running);
    await replaysCalls(packages, running);
    await loadsMlflow(packages, running);
    running = undefined;
    console.log(
      `✓ ${runtime} ${version}: @trialkit/core, /node, /util, /adapter and /otel through ${how}`,
    );
    console.log(
      `✓ ${runtime} ${version}: @trialkit/scorers, judge, judge/openai, judge/generate, replay and report-mlflow through ${how}`,
    );
  }
  process.exitCode = 0;

  // From Node.js, run the same file in the other runtimes.
  if (runtime === 'node' && !runInOtherRuntimes(fileURLToPath(import.meta.url))) {
    process.exitCode = 1;
  }
}

// Only the runtime that starts this file runs the checks: `test/smoke.test.mjs` imports it.
if (import.meta.main) await main();

/**
 * generateCases makes rows from a fake model: the ids have the SHA-256 of the input, which needs
 * crypto.subtle, and the one call has a deadline, which needs a timer that the runtime clears.
 */
export async function generatesCases({ generate }, label) {
  const reply = {
    cases: [
      { input: 'a', expected: null },
      { input: 'b', expected: 'x' },
    ],
  };
  const model = {
    id: 'fake:cases',
    generate: async () => ({ model: 'fake-1', text: JSON.stringify(reply) }),
  };
  const { rows, discarded } = await generate.generateCases({
    model,
    source: { description: 'Tickets.' },
    count: 2,
  });
  const ids = rows.map((row) => row.id);
  if (
    discarded !== 0 ||
    ids.length !== 2 ||
    !ids.every((id) => /^generated-[0-9a-f]{64}$/.test(id))
  ) {
    throw new Error(`${label}: generateCases returned ${JSON.stringify({ ids, discarded })}`);
  }
}

/**
 * A passing eval with a jsonlFile reporter: it writes one file, from RunStarted to RunCompleted.
 * readRuns reads the file back as one complete run.
 */
export async function writesJsonLines({ runEval, rate, jsonlFile, readRuns }, label) {
  const dir = mkdtempSync(join(tmpdir(), 'trialkit-smoke-'));
  try {
    const result = await runEval(
      {
        name: 'smoke',
        dataset: { id: 'smoke', cases: [{ id: 'one', input: 2, expected: 4 }] },
        task: async (input) => input * 2,
        scorers: [
          {
            name: 'equals',
            version: '1',
            score: ({ output, evalCase }) => ({
              value: Number(output === evalCase.expected),
              pass: output === evalCase.expected,
            }),
          },
        ],
        checks: [rate({ name: 'all' }).atLeast(1)],
      },
      { reporters: [jsonlFile({ dir })] },
    );
    if (!result.summary.ok || result.cases[0]?.outcome !== 'pass') {
      throw new Error(`${label}: unexpected result ${JSON.stringify(result.summary)}`);
    }
    const files = readdirSync(dir);
    const types = files.flatMap((file) =>
      readFileSync(join(dir, file), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).type),
    );
    if (files.length !== 1 || types[0] !== 'RunStarted' || types.at(-1) !== 'RunCompleted') {
      throw new Error(`${label}: jsonlFile wrote ${files.length} files: ${types.join(', ')}`);
    }
    const read = [];
    for await (const file of readRuns([dir])) read.push(file);
    const [{ runs, problems } = { runs: [], problems: [] }] = read;
    if (read.length !== 1 || problems.length > 0 || runs.length !== 1) {
      throw new Error(`${label}: readRuns found ${JSON.stringify(read)}`);
    }
    // readRuns leaves out the Attachment events, such as the one of each task call.
    const kept = types.filter((type) => type !== 'Attachment');
    if (
      runs[0].runId !== result.runId ||
      !runs[0].complete ||
      runs[0].events.length !== kept.length
    ) {
      throw new Error(`${label}: readRuns read the run wrong: ${JSON.stringify(runs[0])}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The functions of @trialkit/core/util give the results that their documentation promises. */
export async function usesUtil({ canonicalJson, sha256Hex, describeValue, isPlainObject }, label) {
  const checks = [
    [canonicalJson({ b: 1, a: [2, { d: 4, c: 3 }] }), '{"a":[2,{"c":3,"d":4}],"b":1}'],
    // The SHA-256 of "abc" from FIPS 180-2.
    [await sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    [describeValue({ n: 12n }), '{"n":"12n"}'],
    [isPlainObject(Object.create(null)) && !isPlainObject([]), true],
  ];
  for (const [actual, expected] of checks) {
    if (actual !== expected) {
      throw new Error(
        `${label}: util gave ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`,
      );
    }
  }
}

/** The OTel subpath converts app-collected, SDK-shaped finished spans without an SDK dependency. */
export function importsOtel({ spansOf }, label) {
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const parent = { traceId, spanId: '0000000000000001' };
  const child = { traceId, spanId: '0000000000000002' };
  const spans = spansOf(
    [
      {
        name: 'child',
        spanContext: () => child,
        parentSpanContext: parent,
        startTime: [1_700_000_000, 1_000_000],
        endTime: [1_700_000_000, 2_000_000],
        status: { code: 2 },
        attributes: { 'gen_ai.tool.call.arguments': '{"id":"42"}' },
        ended: true,
        resource: { attributes: { 'service.name': 'outside-core' } },
        events: [{ name: 'ignored' }],
        links: [],
      },
      {
        name: 'parent',
        spanContext: () => parent,
        startTime: [1_700_000_000, 0],
        endTime: [1_700_000_000, 500_000],
        status: { code: 1 },
        attributes: {},
        ended: true,
        resource: { attributes: { 'service.name': 'outside-core' } },
        events: [],
        links: [],
      },
    ],
    { origin: 1_700_000_000_000 },
  );
  const [first, second] = spans;
  if (
    spans.length !== 2 ||
    first?.spanId !== parent.spanId ||
    first.start !== 0 ||
    second?.parentSpanId !== parent.spanId ||
    second.start !== 1 ||
    second.end !== 2 ||
    second.status !== 'error' ||
    JSON.stringify(second.attributes['gen_ai.tool.call.arguments']) !== '{"id":"42"}'
  ) {
    throw new Error(`${label}: @trialkit/core/otel imported ${JSON.stringify(spans)}`);
  }
}

/** createSuite gives the tests and the closing call of an eval, with no test runner. */
export async function runsSuite({ createSuite, rate }, label) {
  const suite = createSuite({
    name: 'suite',
    dataset: { id: 'suite', cases: [{ id: 'one', input: 3, expected: 6 }] },
    task: async (input) => input * 2,
    scorers: [
      {
        name: 'equals',
        version: '1',
        score: ({ output, evalCase }) => ({
          value: Number(output === evalCase.expected),
          pass: output === evalCase.expected,
        }),
      },
    ],
    checks: [rate({ name: 'all' }).atLeast(1)],
  });
  const names = suite.tests.map((test) => test.name);
  if (suite.name !== 'suite' || names.join() !== 'one,set checks') {
    throw new Error(`${label}: createSuite made the tests ${names.join()} for ${suite.name}`);
  }
  for (const test of suite.tests) {
    const report = await test.run();
    if (report.status !== 'pass' || report.warning !== undefined) {
      throw new Error(`${label}: the test ${test.name} reported ${JSON.stringify(report)}`);
    }
  }
  await suite.close();
}

/** A task that never answers: the trial timeout must end the case in `error`. */
export async function timesOutHungTask({ runEval }, label) {
  const { cases } = await runEval(
    {
      name: 'hung',
      dataset: { id: 'hung', cases: [{ id: 'one', input: 0 }] },
      task: () => new Promise(() => {}),
      scorers: [{ name: 'any', version: '1', score: () => ({ value: 1, pass: true }) }],
    },
    { trialTimeoutMs: 50 },
  );
  if (cases[0]?.outcome !== 'error' || !cases[0].reason?.startsWith('TimeoutError')) {
    throw new Error(`${label}: the hung task ended with ${JSON.stringify(cases[0])}`);
  }
}

/** The scorers and the judges run in an eval. A judge hashes its prompt with crypto.subtle. */
export async function runsScorersAndJudges({ runEval }, { scorers, judge }, label) {
  // A model that always gives the same reply: no network.
  const model = (text) => ({ id: 'smoke:judge', generate: async () => ({ text, model: 'smoke' }) });
  const rubric = 'The answer names the capital.';
  const aNumber = {
    '~standard': {
      validate: (value) =>
        typeof value === 'number' ? { value } : { issues: [{ message: 'not a number' }] },
    },
  };
  const definitions = [
    {
      name: 'strings',
      dataset: { id: 'strings', cases: [{ id: 'france', input: 'France', expected: 'Paris' }] },
      task: async () => 'Paris',
      scorers: [
        scorers.exact(),
        scorers.includes(),
        scorers.regex({ pattern: /^Par/ }),
        scorers.editDistance(),
        judge.rubricJudge({ model: model('{"reason":"right","pass":true}'), rubric }),
        judge.classifierJudge({
          model: model('{"reason":"right","label":"good"}'),
          rubric,
          choices: { good: 1, bad: 0 },
        }),
      ],
    },
    {
      name: 'numbers',
      dataset: { id: 'numbers', cases: [{ id: 'abc', input: 'abc', expected: 3 }] },
      task: async (text) => text.length,
      scorers: [scorers.numeric(), scorers.schema({ schema: aNumber })],
    },
    {
      name: 'sets',
      dataset: { id: 'sets', cases: [{ id: 'ab', input: 'a b', expected: ['b', 'a'] }] },
      task: async (text) => text.split(' '),
      scorers: [scorers.setMatch()],
    },
  ];
  for (const definition of definitions) {
    const result = await runEval(definition);
    if (!result.summary.ok || result.cases[0]?.outcome !== 'pass') {
      throw new Error(`${label}: ${definition.name} ended with ${JSON.stringify(result.summary)}`);
    }
  }
}

/** openaiModel turns the client of the OpenAI SDK into a ModelClient, with no network here. */
export async function runsModelAdapter({ openai }, label) {
  const bodies = [];
  const client = {
    baseURL: 'https://openrouter.ai/api/v1',
    chat: {
      completions: {
        create: async (body) => {
          bodies.push(body);
          return {
            model: 'smoke-1',
            choices: [{ message: { content: '{"ok":true}' } }],
            usage: { prompt_tokens: 3, completion_tokens: 2 },
          };
        },
      },
    },
  };
  const model = openai.openaiModel({ client, model: 'smoke' });
  const reply = await model.generate({
    messages: [{ role: 'user', content: 'hi' }],
    jsonSchema: { name: 'smoke', schema: { type: 'object' } },
  });
  const ok =
    model.id === 'openrouter:smoke' &&
    reply.text === '{"ok":true}' &&
    reply.json?.ok === true &&
    reply.usage?.inputTokens === 3 &&
    reply.usage?.outputTokens === 2 &&
    bodies[0]?.response_format?.type === 'json_schema';
  if (!ok) {
    throw new Error(
      `${label}: openaiModel gave ${JSON.stringify({ id: model.id, reply, bodies })}`,
    );
  }
}

/** A call over fetch is recorded into a cassette file, and the replay of that file answers it. */
export async function replaysCalls({ replay }, label) {
  const dir = mkdtempSync(join(tmpdir(), 'trialkit-smoke-'));
  try {
    const path = join(dir, 'cassette.json');
    const bodies = [];
    const live = async (_input, init) => {
      bodies.push(init?.body);
      const headers = { 'content-type': 'application/json' };
      return new Response(JSON.stringify({ answer: 42 }), { status: 200, headers });
    };
    const ask = (fetch, address) => fetch(address, { method: 'POST', body: '{"question":1}' });
    const url = 'https://example.test/v1/answer';
    const recording = replay.recordingFetch(live, [], {
      save: (cassette) => replay.saveCassette(path, cassette),
    });
    const recorded = await (await ask(recording, url)).json();
    const replaying = replay.replayFetch(replay.loadCassette(path));
    const replayed = await (await ask(replaying, url)).json();
    const missing = await ask(replaying, 'https://example.test/other');
    const ok =
      bodies.length === 1 &&
      recorded.answer === 42 &&
      replayed.answer === 42 &&
      missing.status === 404;
    if (!ok) {
      const seen = { bodies, recorded, replayed, missing: missing.status };
      throw new Error(`${label}: replay gave ${JSON.stringify(seen)}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The MLflow reporter loads with its two entries, and loads a prompt from a fake `fetch`. */
export async function loadsMlflow({ mlflow }, label) {
  const fetch = () => {
    throw new Error('the smoke test calls no server');
  };
  const reporter = mlflow.mlflowReporter({
    host: 'http://localhost:5000',
    experimentName: 'smoke',
    fetch,
  });
  if (typeof reporter?.onEvent !== 'function' || typeof mlflow.uploadJsonl !== 'function') {
    throw new Error(`${label}: the MLflow entries are ${Object.keys(mlflow).join()}`);
  }

  // MLflow writes a version number as text, and the tags of a version as a list.
  const tags = [
    { key: 'mlflow.prompt.is_prompt', value: 'true' },
    { key: 'mlflow.prompt.text', value: 'Classify {{ticket}}.' },
  ];
  const body = JSON.stringify({ model_version: { version: '2', tags } });
  const prompt = await mlflow.loadPrompt({
    host: 'http://localhost:5000',
    name: 'triage',
    alias: 'production',
    fetch: async () => ({ ok: true, status: 200, text: async () => body }),
  });
  const expected = { template: 'Classify {{ticket}}.', version: 2, uri: 'prompts:/triage/2' };
  if (JSON.stringify(prompt) !== JSON.stringify(expected)) {
    throw new Error(`${label}: loadPrompt gave ${JSON.stringify(prompt)}`);
  }
}
