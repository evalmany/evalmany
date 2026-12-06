import { unlink } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type * as TraceApi from '@trialkit/cases/traces';
import type { CasesFromTracesOptions, TraceContent, TraceWhere } from '@trialkit/cases/traces';
import { readCases } from '@trialkit/core/node';
import { errorMessage } from '@trialkit/core/util';
import { UsageError } from './args.js';
import type { Io } from './output.js';

const USAGE = `trialkit cases from-traces <paths...> --out <file.yaml|file.jsonl> (--redact <module> | --no-redact)

  --redact <module>          Module with a default redaction function.
  --no-redact                Explicitly keep production data unchanged.
  --error                    Select traces with an error span.
  --attribute <key=value>    Require an attribute (repeatable; values may be JSON).
  --score-below <name=num>   Require a score below a number (repeatable).
  --input <attribute>        Input attribute (default: input.value).
  --output <attribute>       Evidence output attribute (default: output.value).
  --existing <file>          Drop inputs already in this dataset.
  --limit <number>           Maximum cases (default: 50).
  --out <file>               New YAML or JSON Lines case file.
`;

/** Runs the cases subcommand without loading its optional peer for other commands. */
export async function casesCommand(argv: readonly string[], io: Io): Promise<number> {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    io.stdout(USAGE);
    return 0;
  }
  if (argv[0] !== 'from-traces')
    throw new UsageError(`unknown cases command ${JSON.stringify(argv[0])}`);
  const parsed = parseInput(argv);
  if (parsed === 'help') {
    io.stdout(USAGE);
    return 0;
  }
  const { values, positionals, out, limit, where } = parsed;
  const api = await traceApi();
  const redact = values.redact === undefined ? null : await loadRedactor(values.redact);
  const found = await api.readTraces(positionals);
  warnTraceProblems(found.problems, redact !== null, io);
  const existing = values.existing === undefined ? [] : await readExisting(values.existing);
  const options: CasesFromTracesOptions = {
    redact,
    where,
    existing,
    limit,
    ...(values.input === undefined ? {} : { input: values.input }),
    ...(values.output === undefined ? {} : { output: values.output }),
  };
  const result = await api.casesFromTraces(found.traces, options);
  if (result.cases.length === 0) {
    io.stderr(
      `trialkit: no new cases; ${result.matched} matched, ${result.discarded} discarded, ${result.skipped.length} skipped\n`,
    );
    return 1;
  }
  const evidencePath = `${out.slice(0, -extname(out).length)}.evidence.jsonl`;
  // The cases package is an optional peer; other commands must not load it.
  const { writeCases } = await import('@trialkit/cases/write');
  await writeCases(out, result.cases);
  try {
    await api.writeTraceEvidence(evidencePath, result.evidence);
  } catch (error) {
    try {
      await unlink(out);
    } catch (cleanup) {
      throw new Error(`could not remove partial case draft ${out} (${errorMessage(cleanup)})`, {
        cause: error,
      });
    }
    throw error;
  }
  io.stdout(
    `wrote ${result.cases.length} cases to ${out} and ${evidencePath}\n${result.matched} matched; ${result.discarded} discarded; ${result.skipped.length} skipped\n`,
  );
  return 0;
}

function warnTraceProblems(
  problems: readonly TraceApi.TraceProblem[],
  redact: boolean,
  io: Io,
): void {
  for (const { file, line, reason } of problems) {
    const location = line === undefined ? file : `${file}:${line}`;
    io.stderr(`trialkit: warning: ${location}: ${redact ? safeTraceReason(reason) : reason}\n`);
  }
}

/** Before redaction, report only recognized field labels and fixed diagnostic text. */
function safeTraceReason(reason: string): string {
  const field =
    /^(traceId|spanId|parentSpanId|span end timestamp|timestamp|span name|attribute key|kvlist key|AnyValue|trace document|resourceSpans|resource span|resource|scope spans?|spans?|events?|attributes?|array values?|kvlist values?|kvlist entry)(?: |$)/.exec(
      reason,
    )?.[1];
  if (field !== undefined) return `invalid ${field}`;
  if (reason.startsWith('unknown AnyValue field ')) return 'invalid AnyValue';
  if (reason.startsWith('missing parent ')) return 'invalid parentSpanId';
  if (reason.startsWith('invalid JSON')) return 'invalid JSON';
  if (reason.startsWith('cannot read the file')) return 'cannot read the file';
  if (reason.startsWith('no .jsonl file in ')) return 'no .jsonl file in this folder';
  return 'invalid trace record';
}

function parseInput(argv: readonly string[]) {
  const parsed = parseArgs({
    args: [...argv.slice(1)],
    allowPositionals: true,
    strict: true,
    options: {
      out: { type: 'string' },
      redact: { type: 'string' },
      'no-redact': { type: 'boolean' },
      error: { type: 'boolean' },
      attribute: { type: 'string', multiple: true },
      'score-below': { type: 'string', multiple: true },
      input: { type: 'string' },
      output: { type: 'string' },
      existing: { type: 'string' },
      limit: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (parsed.values.help) return 'help' as const;
  const { values, positionals } = parsed;
  const out = values.out;
  if (positionals.length === 0) throw new UsageError('cases from-traces needs at least one path');
  if (out === undefined || out === '' || !['.yaml', '.yml', '.jsonl'].includes(extname(out))) {
    throw new UsageError('--out must name a .yaml, .yml or .jsonl file');
  }
  if ((values.redact === undefined) === (values['no-redact'] !== true)) {
    throw new UsageError('give exactly one of --redact <module> or --no-redact');
  }
  if (
    values.redact === '' ||
    values.input === '' ||
    values.output === '' ||
    values.existing === ''
  ) {
    throw new UsageError('--redact, --input, --output and --existing must not be empty');
  }
  const limit = values.limit === undefined ? 50 : Number(values.limit);
  if (
    (values.limit !== undefined && !/^\d+$/.test(values.limit)) ||
    !Number.isSafeInteger(limit) ||
    limit < 1
  )
    throw new UsageError(`--limit must be a positive integer, got ${JSON.stringify(values.limit)}`);
  const where: TraceWhere = {};
  if (values.error) where.error = true;
  if (values.attribute !== undefined) where.attributes = pairs(values.attribute, false);
  if (values['score-below'] !== undefined)
    where.scoreBelow = pairs(values['score-below'], true) as Record<string, number>;
  return { values, positionals, out, limit, where };
}

async function traceApi(): Promise<typeof TraceApi> {
  try {
    return await import('@trialkit/cases/traces');
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND' &&
      /Cannot find (?:package|module) ['"]@trialkit\/cases(?:\/traces)?['"]/.test(
        errorMessage(error),
      )
    ) {
      throw new UsageError(
        'cases from-traces needs @trialkit/cases; install it with npm i @trialkit/cases',
      );
    }
    throw error;
  }
}

async function loadRedactor(
  path: string,
): Promise<(content: TraceContent) => TraceContent | Promise<TraceContent>> {
  const module: { default?: unknown } = await import(pathToFileURL(resolve(path)).href);
  if (typeof module.default !== 'function')
    throw new UsageError('--redact module must have a default function');
  return module.default as (content: TraceContent) => TraceContent | Promise<TraceContent>;
}

function pairs(values: readonly string[], numeric: boolean): Record<string, unknown> {
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const pair of values) {
    const index = pair.indexOf('=');
    if (index <= 0 || index === pair.length - 1)
      throw new UsageError(`expected key=value, got ${JSON.stringify(pair)}`);
    const name = pair.slice(0, index);
    const text = pair.slice(index + 1);
    if (Object.hasOwn(result, name)) throw new UsageError(`repeated key ${JSON.stringify(name)}`);
    if (numeric) {
      const number = Number(text);
      if (!Number.isFinite(number))
        throw new UsageError(`--score-below must be finite, got ${JSON.stringify(text)}`);
      result[name] = number;
    } else {
      try {
        result[name] = JSON.parse(text) as unknown;
      } catch {
        result[name] = text;
      }
    }
  }
  return result;
}

async function readExisting(path: string) {
  const extension = extname(path);
  if (extension === '.yaml' || extension === '.yml') {
    const { readYamlCases } = await import('@trialkit/cases/yaml');
    return readYamlCases(path);
  }
  if (extension === '.toml') {
    const { readTomlCases } = await import('@trialkit/cases/toml');
    return readTomlCases(path);
  }
  return readCases(path);
}
