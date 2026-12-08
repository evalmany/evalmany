// Scorer results, reasons and caller errors must agree, not just core outcomes.
import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { isMisuse } from '../../packages/core/dist/esm/errors.js';
import {
  abruptCutoff,
  agentResponsiveness,
  audioClipping,
  audioDropout,
  audioGlitch,
  audioIntegrity,
  audioLoop,
  deadStream,
  heldTone,
  responseLatency,
  voiceReliability,
} from '../../packages/scorers/dist/esm/audio.js';
import {
  bleu,
  editDistance,
  exact,
  includes,
  jsonSimilarity,
  listMatch,
  loopCheck,
  membership,
  numeric,
  regex,
  rouge,
  schema,
  setMatch,
  toolCalls,
  toolPolicy,
} from '../../packages/scorers/dist/esm/index.js';
import { expectSame, okOf } from './check.mjs';
import { lexicalRows, loopCheckRows, numericRows, structureRows } from './scorer-rows.mjs';
import { audioScorerNames, callScorerNames, voiceCalls } from './voice-rows.mjs';
import { wellFormedText } from './wire.mjs';

const scorers = {
  bleu,
  editDistance,
  exact,
  includes,
  jsonSimilarity,
  listMatch,
  loopCheck,
  membership,
  numeric,
  regex,
  rouge,
  schema,
  setMatch,
  toolCalls,
  toolPolicy,
  abruptCutoff,
  agentResponsiveness,
  audioClipping,
  audioDropout,
  audioGlitch,
  audioIntegrity,
  audioLoop,
  deadStream,
  heldTone,
  responseLatency,
  voiceReliability,
};

const scorerFixture = JSON.parse(
  readFileSync(new URL('../../spec/fixtures/scorers.json', import.meta.url), 'utf8'),
);
const fixtures = scorerFixture.cases;
const { toolCallLimits } = scorerFixture;
const context = { caseId: 'c', trial: 1, signal: new AbortController().signal, spans: [] };
const text = wellFormedText;
const scalar = fc.oneof(text, fc.integer(), fc.constantFrom(null, true, false));
const options = fc.record({ threshold: fc.constantFrom(0, 1, 0.8, 1e-7, null, '', true) });
const calls = fc.array(
  fc.record({
    name: fc.constantFrom('lookup', 'fetch'),
    args: fc.dictionary(fc.constantFrom('x', 'y'), scalar),
  }),
  { maxLength: 5 },
);

const spans = calls.map((items) => [
  { name: 'chat', spanId: 'model', attributes: { 'gen_ai.operation.name': 'chat' }, status: 'ok' },
  ...items.map((call, index) => ({
    name: call.name,
    spanId: `tool-${index}`,
    attributes: {
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': call.name,
      'gen_ai.tool.call.arguments': call.args,
    },
    status: 'ok',
  })),
]);

// Loop-heavy trajectories: a small alphabet, so that repeats are common, and blocks that repeat on
// purpose. Arguments are missing, null or an object; a call may fail, and a model span may come
// before it.
const loopCall = fc.record({
  name: fc.constantFrom('a', 'b'),
  args: fc.constantFrom(undefined, null, { n: 1 }),
  failed: fc.constantFrom(false, false, false, true),
  model: fc.constantFrom(false, false, false, true),
});
const loopCalls = fc.oneof(
  fc.array(loopCall, { minLength: 1, maxLength: 14 }),
  fc
    .tuple(
      fc.array(loopCall, { maxLength: 2 }),
      fc.array(loopCall, { minLength: 1, maxLength: 3 }),
      fc.integer({ min: 1, max: 5 }),
      fc.array(loopCall, { maxLength: 2 }),
    )
    .map(([before, block, times, after]) => [
      ...before,
      ...Array.from({ length: times }, () => block).flat(),
      ...after,
    ]),
);
const loopSpans = loopCalls.map((items) =>
  items.flatMap((call, index) => [
    ...(call.model
      ? [
          {
            name: 'chat',
            spanId: `model-${index}`,
            attributes: { 'gen_ai.operation.name': 'chat' },
            status: 'ok',
          },
        ]
      : []),
    {
      name: call.name,
      spanId: `tool-${index}`,
      attributes: {
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': call.name,
        ...(call.args !== undefined && { 'gen_ai.tool.call.arguments': call.args }),
      },
      status: call.failed ? 'error' : 'ok',
    },
  ]),
);
const loopRow = fc.record({
  scorer: fc.constant('toolPolicy'),
  spans: loopSpans,
  // The other restrictions are mostly slack, so that a loop is the verdict more often than they are.
  options: fc.record(
    {
      maxConsecutive: fc.integer({ min: 1, max: 4 }),
      allowed: fc.constantFrom(['a', 'b'], ['a', 'b'], ['a', 'b'], ['a', 'b'], ['a', 'b'], ['a']),
      forbidden: fc.constantFrom([], [], [], [], [], [], [], ['b'], ['delete']),
      maxCalls: fc.constantFrom(2, 25, 25, 25, 25, 25, 25, 25),
      allowRepeated: fc.constantFrom(true, true, true, true, true, false),
    },
    { requiredKeys: ['maxConsecutive'] },
  ),
});
const generated = fc.oneof(
  fc.record({
    scorer: fc.constant('exact'),
    output: fc.jsonValue({ maxDepth: 3 }),
    expected: fc.jsonValue({ maxDepth: 3 }),
    options: fc.record({ trim: fc.boolean(), ignoreCase: fc.boolean() }),
  }),
  fc.record({
    scorer: fc.constant('includes'),
    output: text,
    expected: fc.array(text, { minLength: 1, maxLength: 4 }),
    options: fc.record({ mode: fc.constantFrom('all', 'any'), ignoreCase: fc.boolean() }),
  }),
  fc.record({ scorer: fc.constant('editDistance'), output: text, expected: text, options }),
  fc.record({
    scorer: fc.constant('numeric'),
    output: fc.oneof(fc.integer(), fc.constantFrom(1e20, 2 ** 53)),
    expected: fc.oneof(fc.integer(), fc.constantFrom(1e20, 2 ** 53)),
    options: fc.record({ tolerance: fc.constantFrom(0, 0.1, 1) }),
  }),
  fc.record({
    scorer: fc.constant('setMatch'),
    output: fc.array(scalar, { maxLength: 20 }),
    expected: fc.array(scalar, { maxLength: 20 }),
    options: fc.record({ metric: fc.constantFrom('f1', 'jaccard', 'precision', 'recall') }),
  }),
  fc.record({
    scorer: fc.constant('toolCalls'),
    output: calls,
    expected: calls,
    options: fc.record({
      order: fc.constantFrom('exact', 'inOrder', 'any'),
      argsMatch: fc.constantFrom('equal', 'subset', 'ignore'),
    }),
  }),
  fc.record({
    scorer: fc.constant('toolPolicy'),
    spans,
    options: fc.record(
      {
        allowed: fc.array(fc.constantFrom('lookup', 'fetch'), { maxLength: 2 }),
        forbidden: fc.constant(['delete']),
        maxCalls: fc.integer({ min: 0, max: 5 }),
        allowRepeated: fc.boolean(),
        maxConsecutive: fc.integer({ min: 1, max: 4 }),
      },
      { requiredKeys: ['allowed', 'forbidden', 'maxCalls', 'allowRepeated'] },
    ),
  }),
  loopRow,
  fc.record({
    scorer: fc.constant('regex'),
    output: text,
    options: fc.record({
      pattern: fc.constantFrom('a', '😀', '[a-z]+'),
      flags: fc.constantFrom('', 'i', 'im', 's'),
    }),
  }),
  fc.record({
    scorer: fc.constant('schema'),
    output: scalar,
    validatorResult: fc.oneof(
      scalar,
      fc.constantFrom(
        [],
        {},
        { value: 1 },
        { issues: null },
        { issues: [{ message: 'bad', path: ['field', 0] }] },
        { issues: [{ message: 'bad', path: [{ key: 'field' }] }] },
        { issues: [{ message: 'bad', path: [{ key: {} }] }] },
      ),
    ),
  }),
);

// The limits of the shared fixture, for each order: the limit itself is scored, and one call more is
// refused, in the output and in the expected list. One expected call keeps the work of the cheap
// orders small.
function tools(count) {
  return Array.from({ length: count }, (_, index) => ({
    name: 'tool',
    args: { index },
    result: index,
  }));
}
const limitRows = toolCallLimits.flatMap(({ options: mode, limit }) =>
  [
    { output: tools(limit), expected: tools(1) },
    { output: tools(limit + 1), expected: tools(1) },
    { output: tools(1), expected: tools(limit + 1) },
  ].map((lists) => ({
    scorer: 'toolCalls',
    options: { resultsMatch: 'ignore', ...mode },
    ...lists,
  })),
);

// The samples of an audio clip travel as base64 text; a scorer takes bytes.
function nodeAudio(value) {
  if (Array.isArray(value)) return value.map(nodeAudio);
  if (value === null || typeof value !== 'object') return value;
  if ('pcm' in value) return { ...value, pcm: Buffer.from(value.pcm, 'base64') };
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, nodeAudio(item)]));
}

export async function scorerAnswer(row) {
  try {
    const settings = { ...row.options };
    if (row.scorer === 'regex') {
      settings.pattern = new RegExp(settings.pattern, settings.flags);
      delete settings.flags;
    }
    if (row.scorer === 'schema')
      settings.schema = { '~standard': { validate: () => row.validatorResult } };
    const scorer = scorers[row.scorer](settings);
    const result = await scorer.score({
      evalCase: { id: 'c', input: 'q', expected: row.expected },
      output: audioScorerNames.includes(row.scorer) ? nodeAudio(row.output) : row.output,
      ctx: { ...context, spans: row.spans ?? [] },
      spans: row.spans,
    });
    return {
      ok: {
        value: result.value,
        pass: result.pass,
        reason: result.reason,
        data: result.data ?? null,
      },
    };
  } catch (error) {
    return { error: { kind: isMisuse(error) ? 'misuse' : 'invalid', reason: error.message } };
  }
}

export function scorerProperties(oracle) {
  // Both languages get the row as the oracle reads it: `-0` is `0`, and a missing key is absent.
  async function compare(generatedRow) {
    const row = JSON.parse(JSON.stringify(generatedRow));
    const ts = await scorerAnswer(row);
    const py = okOf(await oracle.ask({ op: 'scorer', row }));
    expectSame(ts, py, JSON.stringify(row));
  }
  return [
    {
      name: 'scorers: shared verdict and reason corpus',
      runs: 1,
      seed: 91,
      arbitrary: fc.constant(null),
      async predicate() {
        for (const row of fixtures) await compare(row);
      },
    },
    {
      name: 'scorers: generated values, options and reasons',
      runs: 350,
      seed: 92,
      arbitrary: generated,
      predicate: compare,
    },
    {
      name: 'scorers: generated rouge, bleu and membership',
      runs: 150,
      seed: 191,
      arbitrary: lexicalRows,
      predicate: compare,
    },
    {
      name: 'scorers: generated list matches and JSON similarity',
      runs: 150,
      seed: 192,
      arbitrary: structureRows,
      predicate: compare,
    },
    {
      name: 'scorers: generated loop checks',
      runs: 150,
      seed: 193,
      arbitrary: loopCheckRows,
      predicate: compare,
    },
    {
      name: 'scorers: generated numeric scale and relative tolerance',
      runs: 150,
      seed: 194,
      arbitrary: numericRows,
      predicate: compare,
    },
    {
      name: 'scorers: generated audio and voice calls',
      runs: 100,
      seed: 195,
      arbitrary: voiceCalls,
      async predicate({ call, replies, exchanges }) {
        for (const scorer of callScorerNames) await compare({ scorer, output: call, options: {} });
        await compare({ scorer: 'audioClipping', output: replies, options: {} });
        await compare({ scorer: 'responseLatency', output: exchanges, options: {} });
      },
    },
    {
      name: 'scorers: the tool call limits of the shared fixture',
      runs: 1,
      seed: 95,
      arbitrary: fc.constant(null),
      async predicate() {
        for (const row of limitRows) await compare(row);
      },
    },
    {
      // Loops must fire and must not fire in many of the generated trajectories, or the rows above
      // would agree on a rule that they never reach.
      name: 'scorers: generated loop-heavy tool policies fire and pass',
      runs: 1,
      seed: 96,
      arbitrary: fc.constant(null),
      async predicate() {
        let fired = 0;
        let passed = 0;
        for (const row of fc.sample(loopRow, { numRuns: 300, seed: 96 })) {
          const answer = await scorerAnswer(row);
          await compare(row);
          if (answer.ok?.reason.includes('times in a row')) fired += 1;
          else if (answer.ok?.pass) passed += 1;
        }
        if (fired < 40 || passed < 40) {
          throw new Error(
            `loop rows fired ${fired} and passed ${passed} times in 300; need 40 each`,
          );
        }
      },
    },
  ];
}
