// Properties: `evalmany compare` and `evalmany report` of the two CLIs write the same bytes to
// stdout and stderr, and end with the same exit code, for generated histories (runs with labels,
// config, tags, scores, usage, spans, logs, errors and set checks, whole or cut off) and generated
// options. Each property covers one command and one format.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { main } from '../../packages/cli/dist/esm/cli.js';
import { expectSame, firstDifference } from './check.mjs';
import { CASE_IDS, EVAL_NAMES, historyText, REASONS, runArbitrary } from './histories.mjs';

// Most runs share an eval, a model and some case ids, so that most comparisons have something to
// compare. The others bring the odd names.
const mostly = (first, others) =>
  fc.oneof(
    { weight: 4, arbitrary: fc.constant(first) },
    { weight: 1, arbitrary: fc.constantFrom(...others) },
  );
const run = runArbitrary({
  words: fc.constantFrom(...REASONS),
  evalName: mostly('classify', EVAL_NAMES),
  model: mostly('alpha', ['alpha', 'beta']),
  caseIds: fc.oneof(
    {
      weight: 3,
      arbitrary: fc.shuffledSubarray(CASE_IDS.slice(0, 8), { minLength: 2, maxLength: 6 }),
    },
    { weight: 1, arbitrary: fc.shuffledSubarray(CASE_IDS, { minLength: 1, maxLength: 6 }) },
  ),
});
const runList = fc.array(run, { minLength: 1, maxLength: 3 });
const histories = fc.record({ base: runList, head: runList });

const by = fc.constantFrom('model', 'model,prompt', 'prompt', '', 'config.model', 'config');
const k = fc.constantFrom('1', '1,2', '2,5');
const evalName = fc.constantFrom('classify', 'eval-2');
// What `--base-config` and `--head-config` take: a config hash or its first digits, and fields of
// the configs of `histories.mjs` as JSON, as a string or as text that is not a selector at all.
const configSelector = fc.constantFrom(
  'model=a',
  'model=b',
  'model="a"',
  'temperature=0.5',
  'effort=low',
  'nested.deep=[1,"x"]',
  'model=null',
  `sha256:${'1'.repeat(64)}`,
  'sha256:2',
  `sha256:${'3'.repeat(8)}…`,
  'x',
  '=1',
);
const selectors = fc.array(configSelector, { minLength: 1, maxLength: 2 });
const compareOptions = fc.record(
  {
    'fail-on-regression': fc.boolean(),
    'no-gate-rate': fc.boolean(),
    'allow-missing-base': fc.boolean(),
    by,
    k,
    eval: evalName,
    'gate-flips': fc.constantFrom('all', 'none', 'regression,plain'),
    'max-cost': fc.constantFrom('0', '0.01', '1'),
    'min-coverage': fc.constantFrom('0.01', '0.5', '0.8', '1', '0', '1.5'),
    'allow-dataset-change': fc.boolean(),
    'allow-removed': fc.array(fc.constantFrom(...EVAL_NAMES, 'missing'), {
      minLength: 1,
      maxLength: 2,
    }),
    'base-config': selectors,
    'head-config': selectors,
  },
  { requiredKeys: [] },
);
// Time text near the edges of the grammar: both CLIs accept the same texts for `--since`.
const timePart = (max, width = 2) =>
  fc.integer({ min: 0, max }).map((n) => String(n).padStart(width, '0'));
const sinceText = fc
  .tuple(
    timePart(9999, 4),
    timePart(13),
    timePart(32),
    fc.constantFrom('T', 't', ' ', ''),
    timePart(25),
    timePart(61),
    timePart(61),
    fc.constantFrom('', '.5', '.123456'),
    fc.constantFrom('Z', 'z', '+00:00', '-05:30', '+24:00', '+0530', ''),
  )
  .map(([y, mo, d, sep, h, mi, s, fraction, zone]) =>
    sep === '' ? `${y}-${mo}-${d}` : `${y}-${mo}-${d}${sep}${h}:${mi}:${s}${fraction}${zone}`,
  );
const reportOptions = fc.record(
  {
    by,
    k,
    eval: evalName,
    mark: fc.constantFrom('prompt', 'model', '', 'commit'),
    since: fc.oneof(
      fc.constantFrom('2026-11-02', '2026-11-01T12:00:00Z', '2026-11-01T10:30:00+02:00'),
      sinceText,
    ),
    last: fc.constantFrom('1', '2'),
  },
  { requiredKeys: [] },
);

/** `--name value` for each option (once for each item of a list), `--name=` for an empty value, and `--name` for a flag. */
function optionArguments(options) {
  return Object.entries(options).flatMap(([name, value]) => {
    if (Array.isArray(value)) return value.flatMap((item) => [`--${name}`, item]);
    if (value === false) return [];
    if (value === true) return [`--${name}`];
    return value === '' ? [`--${name}=`] : [`--${name}`, value];
  });
}

/** Runs the CLI of TypeScript in this process. */
async function typescriptCli(args) {
  let stdout = '';
  let stderr = '';
  const code = await main(args, {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

export function cliProperties(oracle, { directory }) {
  const base = join(directory, 'cli-base.jsonl');
  const head = join(directory, 'cli-head.jsonl');
  const property = ({ name, command, format, options, runs, seed }) => ({
    name,
    runs,
    seed,
    arbitrary: fc.record({ histories, options }),
    async predicate({ histories: chosen, options: given }) {
      writeFileSync(base, historyText(chosen.base, { side: 'base', day: 1 }));
      writeFileSync(head, historyText(chosen.head, { side: 'head', day: 2 }));
      const args = [command, base, head, '--format', format, ...optionArguments(given)];
      const ts = await typescriptCli(args);
      const reply = await oracle.ask({ op: 'cli', args });
      const difference =
        reply.ok && ts.stdout !== reply.ok.stdout
          ? firstDifference(ts.stdout, reply.ok.stdout)
          : '';
      expectSame(
        { ok: ts },
        reply,
        `${args.slice(0, 1).concat(args.slice(3)).join(' ')}\n    ${difference}`,
      );
    },
  });
  return [
    property({
      name: 'CLI compare JSON',
      command: 'compare',
      format: 'json',
      options: compareOptions,
      runs: 120,
      seed: 862491,
    }),
    property({
      name: 'CLI compare text',
      command: 'compare',
      format: 'text',
      options: compareOptions,
      runs: 120,
      seed: 862492,
    }),
    property({
      name: 'CLI compare Markdown',
      command: 'compare',
      format: 'markdown',
      options: compareOptions,
      runs: 120,
      seed: 862493,
    }),
    property({
      name: 'CLI report JSON',
      command: 'report',
      format: 'json',
      options: reportOptions,
      runs: 80,
      seed: 862494,
    }),
    property({
      name: 'CLI report Markdown',
      command: 'report',
      format: 'markdown',
      options: reportOptions,
      runs: 120,
      seed: 862495,
    }),
  ];
}
