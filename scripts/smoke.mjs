// Loads the built @trialkit/core, @trialkit/core/node, @trialkit/core/util, @trialkit/core/adapter
// and @trialkit/core/otel through `import` and through `require`. With each, it runs an eval that
// writes JSON Lines with jsonlFile and reads the file back with readRuns, calls the util functions,
// runs the tests and the closing call of a suite from createSuite (the part of a runner adapter
// that does not depend on the runner), and runs an eval whose task never answers, which
// trialTimeoutMs must end in `error`. It does the same with the other packages that run in every
// runtime: it runs the scorers and the judges in an eval, a model adapter, a record and a replay
// of a call, and loads the MLflow reporter. It also reads a case file (YAML and TOML), a template
// file and a prompt file from a temp folder with @trialkit/cases/yaml, @trialkit/cases/toml and
// @trialkit/judge/yaml, and runs an eval with the judge that the prompt file makes: the parsers
// `yaml` and `smol-toml` must resolve in each runtime as they do in an app. `pnpm smoke` runs this
// file in Node.js, and also in Bun and Deno, each as a plain script with no test runner that keeps
// the process alive. A runtime that is not installed is skipped, except in CI (the variable `CI`),
// where it fails the check.
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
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
// The runtime-neutral packages and their installed SDK peers. Runner adapters and Node-only
// reporters stay outside this smoke. The file readers resolve their parsers as in an app.
const packageLoaders = {
  import: async () => ({
    scorers: await import('@trialkit/scorers'),
    judge: await import('@trialkit/judge'),
    metrics: await import('@trialkit/judge/metrics'),
    openai: await import('@trialkit/judge/openai'),
    anthropic: await import('@trialkit/judge/anthropic'),
    coreAiSdk: await import('@trialkit/core/ai-sdk'),
    aiSdk: await import('@trialkit/judge/ai-sdk'),
    aiTesting: await import('ai/test'),
    typesafe: await import('@trialkit/judge/typesafe'),
    otel: await import('@trialkit/report-otel'),
    otelSdk: await import('@opentelemetry/sdk-trace-base'),
    testing: await import('@trialkit/core/testing'),
    generate: await import('@trialkit/judge/generate'),
    replay: { ...(await import('@trialkit/replay')), ...(await import('@trialkit/replay/node')) },
    mlflow: {
      ...(await import('@trialkit/report-mlflow')),
      ...(await import('@trialkit/report-mlflow/node')),
    },
    cases: {
      yaml: await import('@trialkit/cases/yaml'),
      toml: await import('@trialkit/cases/toml'),
    },
    judgeYaml: await import('@trialkit/judge/yaml'),
  }),
  require: () => ({
    scorers: requireModule('@trialkit/scorers'),
    judge: requireModule('@trialkit/judge'),
    metrics: requireModule('@trialkit/judge/metrics'),
    openai: requireModule('@trialkit/judge/openai'),
    anthropic: requireModule('@trialkit/judge/anthropic'),
    coreAiSdk: requireModule('@trialkit/core/ai-sdk'),
    aiSdk: requireModule('@trialkit/judge/ai-sdk'),
    aiTesting: requireModule('ai/test'),
    typesafe: requireModule('@trialkit/judge/typesafe'),
    otel: requireModule('@trialkit/report-otel'),
    otelSdk: requireModule('@opentelemetry/sdk-trace-base'),
    testing: requireModule('@trialkit/core/testing'),
    generate: requireModule('@trialkit/judge/generate'),
    replay: { ...requireModule('@trialkit/replay'), ...requireModule('@trialkit/replay/node') },
    mlflow: {
      ...requireModule('@trialkit/report-mlflow'),
      ...requireModule('@trialkit/report-mlflow/node'),
    },
    cases: {
      yaml: requireModule('@trialkit/cases/yaml'),
      toml: requireModule('@trialkit/cases/toml'),
    },
    judgeYaml: requireModule('@trialkit/judge/yaml'),
  }),
};
const CASES_YAML =
  'cases:\n  - id: refund\n    input: Where is my refund?\n    expected: It takes 5 days.\n';
const CASES_TOML =
  '[[cases]]\nid = "refund"\ninput = "Where is my refund?"\nexpected = "It takes 5 days."\n';
// The `|-` text has line breaks. `{{rubric}}`, `{{request}}`, `{{sources}}` and `{{answer}}` are
// the placeholders that metricJudge requires for faithfulnessV1.
const PROMPT_YAML = [
  'system: |-',
  '  You grade faithfulness.',
  '',
  '  Rubric: {{rubric}}',
  'user: |-',
  '  Question: {{request}}',
  '',
  '  Sources: {{sources}}',
  '',
  '  Answer: {{answer}}',
  '',
].join('\n');
const TEMPLATE_YAML = [
  'id: polite',
  'version: "1"',
  'description: Checks politeness.',
  'output: verdict',
  'evidence: [answer]',
  'rubric: optional',
  'system: |-',
  '  Grade politeness. Rubric: {{rubric}}',
  'user: |-',
  '  Answer: {{answer}}',
  'schema:',
  '  type: object',
  '  properties:',
  '    reason: { type: string }',
  '    pass: { type: boolean }',
  '  required: [reason, pass]',
  '  additionalProperties: false',
  '',
].join('\n');

// The version is in the log of each leg of CI, which installs an exact version of each runtime.
const { runtime, version } = runningRuntime();

function runningRuntime() {
  if (globalThis.Deno) return { runtime: 'deno', version: globalThis.Deno.version.deno };
  if (globalThis.Bun) return { runtime: 'bun', version: globalThis.Bun.version };
  return { runtime: 'node', version: process.versions.node };
}

// Check resolution in the actual Bun install, not in a second copy built just for a test.
function checkBunInstall() {
  const root = realpathSync.native(process.cwd());
  const parent = fileURLToPath(import.meta.resolve('@trialkit/cases/toml'));
  for (const spec of [
    '@trialkit/core',
    'yaml',
    'smol-toml',
    'ai',
    // A peer of `ai`; a parent folder's node_modules must not satisfy it.
    'zod',
    '@opentelemetry/api',
    '@opentelemetry/sdk-trace-base',
  ]) {
    const resolved = realpathSync.native(globalThis.Bun.resolveSync(spec, parent));
    const path = relative(root, resolved);
    if (isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`)) {
      throw new Error(`Bun resolved ${spec} outside the scratch install: ${resolved}`);
    }
    if (spec === '@trialkit/core' && !path.split(sep).includes('dist')) {
      throw new Error(`Bun did not resolve the built core: ${resolved}`);
    }
  }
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
  if (runtime === 'bun') checkBunInstall();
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
    await runsAdditionalEntries(packages, running);
    await runsAiSdk(packages, running);
    await runsTypesafe(packages, running);
    await exportsOtel(trialkit, packages, running);
    await generatesCases(packages, running);
    await replaysCalls(packages, running);
    await loadsMlflow(packages, running);
    await readsFiles(trialkit, packages, running);
    running = undefined;
    console.log(
      `✓ ${runtime} ${version}: @trialkit/core, /node, /util, /adapter, /otel, /ai-sdk and /testing through ${how}`,
    );
    console.log(
      `✓ ${runtime} ${version}: @trialkit/scorers, judge, judge/metrics, judge/openai, judge/anthropic, judge/ai-sdk, judge/typesafe, judge/generate, replay, report-mlflow and report-otel through ${how}`,
    );
    console.log(
      `✓ ${runtime} ${version}: @trialkit/cases/yaml, /toml and @trialkit/judge/yaml through ${how}`,
    );
  }
  process.exitCode = 0;

  // From Node.js, run the same file in the other runtimes.
  if (runtime === 'node') {
    if (!runInOtherRuntimes(fileURLToPath(import.meta.url))) process.exitCode = 1;
    const packages = fileURLToPath(new URL('../packages/', import.meta.url));
    for (const name of readdirSync(packages)) {
      const config = join(packages, name, 'dist', 'tsconfig.json');
      if (existsSync(config)) throw new Error(`The smoke left a config in the build: ${config}`);
    }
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
    // readRuns leaves out the AttachmentAdded events, such as the one of each task call.
    const kept = types.filter((type) => type !== 'AttachmentAdded');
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
export async function runsSuite({ createSuite, createSuiteScopes, rate }, label) {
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
  const tests = suite.testsFor(createSuiteScopes()(undefined));
  const names = tests.map((test) => test.name);
  if (suite.name !== 'suite' || names.join() !== 'one,set checks') {
    throw new Error(`${label}: createSuite made the tests ${names.join()} for ${suite.name}`);
  }
  for (const test of tests) {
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
            choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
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

/** Exercise the peer-free testing, AI SDK span and Anthropic adapter entries. */
export async function runsAdditionalEntries({ testing, coreAiSdk, anthropic }, label) {
  const ctx = testing.trialContext({ caseId: 'smoke' });
  ctx.metric('steps', 1);
  if (ctx.metrics.steps !== 1) throw new Error(`${label}: trialContext lost the metric`);

  const spans = await coreAiSdk.spansOfAiSdk({
    steps: [{ model: { modelId: 'smoke' }, toolCalls: [{ toolName: 'lookup', toolCallId: '1' }] }],
  });
  if (spans.length !== 2 || spans[1]?.name !== 'execute_tool lookup') {
    throw new Error(`${label}: spansOfAiSdk gave ${JSON.stringify(spans)}`);
  }

  const bodies = [];
  const client = {
    messages: {
      create: async (body) => {
        bodies.push(body);
        return {
          model: 'smoke-1',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '{"ok":true}' }],
          usage: { input_tokens: 3, output_tokens: 2 },
        };
      },
    },
  };
  const model = anthropic.anthropicModel({ client, model: 'smoke' });
  const reply = await model.generate({
    messages: [{ role: 'user', content: 'hi' }],
    jsonSchema: { name: 'smoke', schema: { type: 'object' } },
  });
  if (
    model.id !== 'anthropic:smoke' ||
    reply.json?.ok !== true ||
    reply.usage?.inputTokens !== 3 ||
    bodies[0]?.output_config?.format?.type !== 'json_schema'
  ) {
    throw new Error(`${label}: anthropicModel gave ${JSON.stringify({ reply, bodies })}`);
  }
}

/** The real AI SDK generates structured output through a fake provider transport. */
export async function runsAiSdk({ aiSdk, aiTesting }, label) {
  const calls = [];
  const provider = new aiTesting.MockLanguageModelV3({
    modelId: 'smoke-model',
    doGenerate: async (options) => {
      calls.push(options);
      return {
        content: [{ type: 'text', text: '{"pass":true}' }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 11, noCache: 11, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 7, text: 7, reasoning: undefined },
        },
        warnings: [],
      };
    },
  });
  const model = aiSdk.aiSdkModel({ model: provider, id: 'fake:smoke-ai' });
  const reply = await model.generate({
    messages: [{ role: 'user', content: 'Return a passing verdict.' }],
    maxOutputTokens: 128,
    jsonSchema: {
      name: 'verdict',
      schema: {
        type: 'object',
        properties: { pass: { type: 'boolean' } },
        required: ['pass'],
        additionalProperties: false,
      },
    },
  });
  if (
    model.id !== 'fake:smoke-ai' ||
    reply.json?.pass !== true ||
    reply.usage?.inputTokens !== 11 ||
    reply.usage?.outputTokens !== 7 ||
    calls.length !== 1 ||
    calls[0]?.maxOutputTokens !== 128 ||
    calls[0]?.responseFormat?.type !== 'json'
  ) {
    throw new Error(`${label}: aiSdkModel gave ${JSON.stringify({ reply, calls })}`);
  }
}

/** TypeSafe request serialization and reply parsing use only a local fake fetch. */
export async function runsTypesafe({ typesafe }, label) {
  const calls = [];
  const client = typesafe.typesafeDecisions({
    apiKey: 'smoke-not-a-secret',
    model: 'system-one-smoke',
    baseUrl: 'https://typesafe.invalid',
    fetch: async (url, options) => {
      calls.push({ url, method: options.method, body: JSON.parse(options.body) });
      return new Response(
        JSON.stringify({
          model: 'system-one-smoke',
          answers: { correct: { type: 'noul', noul: 0.9 } },
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    },
  });
  const reply = await client.decide({
    state: { ticket: 'refund' },
    questions: [{ name: 'correct', kind: 'yesNo', text: 'Is the answer correct?' }],
  });
  if (
    client.id !== 'typesafe:system-one-smoke' ||
    reply.model !== 'system-one-smoke' ||
    reply.answers[0]?.name !== 'correct' ||
    reply.answers[0]?.probability !== 0.9 ||
    calls.length !== 1 ||
    calls[0]?.url !== 'https://typesafe.invalid/v1/systemone' ||
    calls[0]?.method !== 'POST' ||
    calls[0]?.body?.state?.ticket !== 'refund' ||
    calls[0]?.body?.questions?.correct?.type !== 'noul'
  ) {
    throw new Error(`${label}: typesafeDecisions gave ${JSON.stringify({ reply, calls })}`);
  }
}

/** A local SDK tracer imports a finished span and exports it with the eval's trace hierarchy. */
export async function exportsOtel({ runEval, spansOf }, { otel, otelSdk }, label) {
  const exporter = new otelSdk.InMemorySpanExporter();
  const provider = new otelSdk.BasicTracerProvider({
    spanProcessors: [new otelSdk.SimpleSpanProcessor(exporter)],
  });
  try {
    const tracer = provider.getTracer('smoke');
    tracer.startSpan('source-span').end();
    await provider.forceFlush();
    const imported = spansOf(exporter.getFinishedSpans());
    exporter.reset();
    const result = await runEval(
      {
        name: 'otel-smoke',
        dataset: { cases: [{ id: 'one', input: 'question' }] },
        task: (_input, ctx) => {
          for (const span of imported) ctx.span(span);
          return 'answer';
        },
        scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
      },
      { reporters: [otel.otelReporter({ tracer })] },
    );
    await provider.forceFlush();
    const spans = exporter.getFinishedSpans();
    const trial = spans.find((span) => span.name.startsWith('trialkit.trial'));
    const recorded = spans.find((span) => span.name === 'source-span');
    if (
      !result.summary.ok ||
      result.reporterErrors.length !== 0 ||
      spans.length !== 4 ||
      trial === undefined ||
      recorded?.parentSpanContext?.spanId !== trial.spanContext().spanId
    ) {
      throw new Error(
        `${label}: otelReporter exported ${JSON.stringify({ summary: result.summary, spans: spans.map((span) => span.name) })}`,
      );
    }
  } finally {
    await provider.shutdown();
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
      save: (cassette) => replay.writeCassette(path, cassette),
    });
    const recorded = await (await ask(recording, url)).json();
    await recording.close();
    const replaying = replay.replayFetch(replay.readCassette(path));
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

/**
 * The file readers find `yaml` and `smol-toml` in the runtime, and refuse a bad file with its line.
 * The prompt that readPrompt reads goes through metricJudge and runEval with a fake model: the model
 * gets the text of the file, and the score records the override.
 */
export async function readsFiles({ runEval }, { cases, judge, judgeYaml, metrics }, label) {
  const dir = mkdtempSync(join(tmpdir(), 'trialkit-smoke-'));
  try {
    const file = (name, text) => {
      const path = join(dir, name);
      writeFileSync(path, text);
      return path;
    };
    const yamlCases = cases.yaml.readYamlCases(file('cases.yaml', CASES_YAML));
    const tomlCases = cases.toml.readTomlCases(file('cases.toml', CASES_TOML));
    if (JSON.stringify(yamlCases) !== JSON.stringify(tomlCases) || yamlCases[0]?.id !== 'refund') {
      throw new Error(`${label}: the case files gave ${JSON.stringify({ yamlCases, tomlCases })}`);
    }
    const mapping = cases.yaml.readYamlMapping(
      file('settings.yaml', 'name: smoke\nlist: [a, b]\n'),
    );
    if (JSON.stringify(mapping) !== '{"name":"smoke","list":["a","b"]}') {
      throw new Error(`${label}: readYamlMapping gave ${JSON.stringify(mapping)}`);
    }
    const bad = file('bad.yaml', 'a: 1\na: 2\n');
    expectsProblem(label, () => cases.yaml.readYamlMapping(bad), `${bad}:2: `);
    const template = judgeYaml.readTemplate(file('template.yaml', TEMPLATE_YAML));
    if (template.id !== 'polite' || template.system !== 'Grade politeness. Rubric: {{rubric}}') {
      throw new Error(`${label}: readTemplate gave ${JSON.stringify(template)}`);
    }
    judge.metricJudge({ template }, { model: fakeJudgeModel([]) });

    const prompt = judgeYaml.readPrompt(file('prompt.yaml', PROMPT_YAML));
    const requests = [];
    const scorer = judge.metricJudge(metrics.faithfulnessV1, {
      model: fakeJudgeModel(requests),
      prompt,
      evidence: (evalCase, output) => ({
        request: evalCase.input,
        sources: [evalCase.expected],
        answer: output,
      }),
    });
    const result = await runEval({
      name: 'read-prompt',
      dataset: { id: 'read-prompt', cases: yamlCases },
      task: async () => 'It takes 5 days.',
      scorers: [scorer],
    });
    const [system, user] = (requests[0]?.messages ?? []).map((message) => message.content);
    const judged = result.cases[0]?.trials[0]?.scores[0]?.data?.judge;
    const sent =
      requests.length === 1 &&
      system?.startsWith('You grade faithfulness.\n\nRubric: ') &&
      user?.startsWith('Question: Where is my refund?\n\nSources: ') &&
      user.endsWith('\n\nAnswer: It takes 5 days.') &&
      !`${system}${user}`.includes('{{');
    if (!(result.summary.ok && sent) || judged?.promptSource !== 'override') {
      const seen = { summary: result.summary, system, user, judged };
      throw new Error(`${label}: the judge with the prompt file gave ${JSON.stringify(seen)}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A judge model that records each request and always answers with a pass. */
function fakeJudgeModel(requests) {
  return {
    id: 'smoke:judge',
    generate: async (request) => {
      requests.push(request);
      return { model: 'smoke', text: '{"reason":"right","pass":true}' };
    },
  };
}

/** `read()` must throw a TypeError whose message starts with `prefix`: the file and its line. */
function expectsProblem(label, read, prefix) {
  try {
    read();
  } catch (error) {
    if (error instanceof TypeError && error.message.startsWith(prefix)) return;
    throw new Error(`${label}: expected a TypeError that starts "${prefix}", got ${error}`);
  }
  throw new Error(`${label}: a file with a duplicate key was read`);
}
