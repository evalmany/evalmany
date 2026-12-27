import { lstat, readdir, readFile, stat, unlink } from 'node:fs/promises';
import { isIP } from 'node:net';
import { dirname, extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, TextDecoder } from 'node:util';
import type {
  CasesFromTracesOptions,
  casesFromTraces,
  Trace,
  TraceContent,
  TraceProblem,
  TraceWhere,
} from '@evalmany/cases/traces';
import type { ModelClient } from '@evalmany/core';
import { redactDiagnostic } from '@evalmany/core/internal';
import { readCases } from '@evalmany/core/node';
import { describeValue, errorMessage, isPlainObject, trimText } from '@evalmany/core/util';
import type { SourceDocument } from '@evalmany/judge/generate';
import { UsageError } from './args.js';
import type { Io } from './output.js';

const TRACE_USAGE = `evalmany cases from-traces <paths...> --out <file.yaml|file.yml|file.jsonl> (--redact <module> | --no-redact)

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

const GENERATE_USAGE = `evalmany cases generate <paths...> --base-url <url> --model <id> --out <file> (--redact <module> | --no-redact)

  --base-url <url>            Complete API base URL (required), e.g. https://api.openai.com/v1.
  --model <id>                Model ID at that URL (required).
  --api-key-env <name>        Key variable (default: OPENAI_API_KEY).
  --redact <module>           Module with a default function that redacts document text.
  --no-redact                 Explicitly send document text unchanged.
  --count <number>            Number of candidates, 1 to 100 (default: 5).
  --existing <file>           Drop inputs already in this dataset (default: none).
  --out <file>                New YAML or JSON Lines case file (required).
`;

const DRAFT_OPTIONS = {
  out: { type: 'string' },
  redact: { type: 'string' },
  'no-redact': { type: 'boolean' },
  existing: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const;

/** Runs the cases subcommand without loading its optional peer for other commands. */
export async function casesCommand(argv: readonly string[], io: Io): Promise<number> {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    io.stdout(`${TRACE_USAGE}\n${GENERATE_USAGE}`);
    return 0;
  }
  if (argv[0] === 'generate') return generateDraft(argv.slice(1), io);
  if (argv[0] !== 'from-traces')
    throw new UsageError(`unknown cases command ${JSON.stringify(argv[0])}`);
  const parsed = parseInput(argv);
  if (parsed === 'help') {
    io.stdout(TRACE_USAGE);
    return 0;
  }
  const { values, positionals, out, limit, where } = parsed;
  const api = await optionalPeer('from-traces', 'cases', () => import('@evalmany/cases/traces'));
  const redact =
    values.redact === undefined ? null : await loadRedactor<TraceContent>(values.redact);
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
  const result = await projectTraceDraft(api.casesFromTraces, found.traces, options);
  if (result.cases.length === 0) {
    io.stderr(
      `evalmany: no new cases; ${result.matched} matched, ${result.discarded} discarded, ${result.skipped.length} skipped\n`,
    );
    return 1;
  }
  const evidencePath = `${out.slice(0, -extname(out).length)}.evidence.jsonl`;
  // The cases package is an optional peer; other commands must not load it.
  const { writeCases } = await import('@evalmany/cases/write');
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

async function projectTraceDraft(
  project: typeof casesFromTraces,
  traces: readonly Trace[],
  options: CasesFromTracesOptions,
) {
  const { redact } = options;
  if (redact === null) return project(traces, options);
  let traceId: string | undefined;
  try {
    return await project(traces, {
      ...options,
      redact: (content) => {
        traceId = content.traceId;
        return redact(content);
      },
    });
  } catch (error) {
    // Keep validation of the hook's return inside the same boundary as the hook.
    if (traceId === undefined) throw error;
    const position = traces.findIndex((trace) => trace.traceId === traceId) + 1;
    throw new Error(`--redact failed for trace #${position}`);
  }
}

function parseGenerateArgs(argv: readonly string[]) {
  const args = [...argv];
  const keyOption = { 'api-key-env': { type: 'string' } } as const;
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        ...DRAFT_OPTIONS,
        ...keyOption,
        'base-url': { type: 'string' },
        model: { type: 'string' },
        count: { type: 'string' },
      },
    });
  } catch (error) {
    if (
      !(
        error instanceof TypeError &&
        String((error as NodeJS.ErrnoException).code).startsWith('ERR_PARSE_ARGS_')
      )
    )
      throw error;
    // Recover the key variable even when the first bad option came before it.
    const { values } = parseArgs({
      args,
      options: keyOption,
      allowPositionals: true,
      strict: false,
    });
    const variable = values['api-key-env'];
    const { value } = draftKey(typeof variable === 'string' ? variable : undefined);
    const message = /https?:\/\//i.test(error.message)
      ? 'invalid cases generate option containing a redacted URL; check --base-url'
      : error.message;
    throw hideKey(new UsageError(message), value);
  }
}

function draftKey(name = 'OPENAI_API_KEY'): { name: string; value: string } {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
    throw new UsageError('--api-key-env must name an environment variable');
  const value = Object.hasOwn(process.env, name) ? (process.env[name] ?? '') : '';
  return { name, value };
}

async function generateDraft(argv: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parseGenerateArgs(argv);
  if (values.help) {
    io.stdout(GENERATE_USAGE);
    return 0;
  }
  const { name: keyEnv, value: apiKey } = draftKey(values['api-key-env']);
  try {
    if (positionals.includes(''))
      throw new UsageError('cases generate source paths must not be empty');
    const out = draftPath('generate', positionals, values);
    const count = candidateCount(values.count);
    checkDraftKey(keyEnv, apiKey);
    const model = await draftModel(values, apiKey);
    const { requireCaseWriter, writeCases } = await optionalPeer(
      'generate',
      'cases',
      () => import('@evalmany/cases/write'),
    );
    const { generateCases } = await optionalPeer(
      'generate',
      'judge',
      () => import('@evalmany/judge/generate'),
    );
    await checkNewDraft(out);
    try {
      requireCaseWriter(out);
    } catch (error) {
      throw new UsageError(errorMessage(error));
    }
    const existing = values.existing === undefined ? [] : await readExisting(values.existing);
    const documents = await sourceDocuments(positionals, values.redact);
    const { rows, discarded } = await generateCases({
      model,
      source: { documents },
      count,
      existing,
    });
    const exposed = rows.findIndex((row) => containsCredential(row, apiKey));
    if (exposed !== -1)
      throw new Error(`generated case ${exposed + 1} contains the API key; no draft was written`);
    await writeCases(out, rows);
    io.stdout(`wrote ${rows.length} cases to ${out}; ${discarded} discarded\n`);
    return 0;
  } catch (error) {
    throw hideKey(error, apiKey);
  }
}

function checkDraftKey(name: string, key: string): void {
  if (trimText(key) === '')
    throw new UsageError(
      `${name} is unset or blank; set it or choose another variable with --api-key-env`,
    );
  if (/[^!-~]/u.test(key))
    throw new UsageError(`${name} is not a visible ASCII key; correct it or use --api-key-env`);
}

function hideKey(error: unknown, key: string): unknown {
  const message = errorMessage(error);
  const clean = redactDiagnostic(message, key);
  if (clean === message) return error;
  return error instanceof UsageError ? new UsageError(clean) : new Error(clean);
}

/** The generator bounds row depth. Check parsed data before the writer escapes strings. */
function containsCredential(value: unknown, key: string): boolean {
  if (Array.isArray(value)) return value.some((item) => containsCredential(item, key));
  if (isPlainObject(value)) {
    for (const field in value) {
      if (
        Object.hasOwn(value, field) &&
        (field.includes(key) || containsCredential(value[field], key))
      )
        return true;
    }
    return false;
  }
  return value !== undefined && String(value).includes(key);
}

function candidateCount(text = '5'): number {
  const count = Number(text);
  if (!/^\d+$/.test(text) || count < 1 || count > 100)
    throw new UsageError(`--count must be an integer from 1 to 100, got ${describeValue(text)}`);
  return count;
}

function hasExplicitHttpAuthority(url: string): boolean {
  if (/[^!-~]/u.test(url)) return false;
  const host = /^https?:\/\/([a-z0-9._-]+|\[[a-f0-9:.]+\])(?::[0-9]{1,5})?(?:\/[^?#\\]*)?$/i.exec(
    url,
  )?.[1];
  if (host === undefined) return false;
  // WHATWG can reinterpret numeric host shorthands that urllib passes through.
  const name = host.endsWith('.') ? host.slice(0, -1) : host;
  const last = name.slice(name.lastIndexOf('.') + 1);
  return !/^(?:[0-9]+|0x[0-9a-f]*)$/i.test(last) || isIP(name) === 4;
}

async function draftModel(
  values: { 'base-url'?: string; model?: string },
  apiKey: string,
): Promise<ModelClient> {
  const { 'base-url': baseURL, model } = values;
  if (baseURL === undefined || trimText(baseURL) === '')
    throw new UsageError('--base-url is required; give the provider API base URL');
  if (!hasExplicitHttpAuthority(baseURL))
    throw new UsageError(
      '--base-url must be an explicit HTTP(S) URL with a host and no credentials, query or fragment',
    );
  if (model === undefined || trimText(model) === '')
    throw new UsageError('--model is required; give the model ID at --base-url');
  const { openaiCompatible } = await optionalPeer(
    'generate',
    'judge',
    () => import('@evalmany/judge/openai'),
  );
  try {
    return openaiCompatible({ baseURL, apiKey, models: { text: model } }).model;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new UsageError(`invalid --base-url: ${errorMessage(error)}`);
  }
}

async function checkNewDraft(out: string): Promise<void> {
  try {
    await lstat(out);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (!(await stat(dirname(out))).isDirectory())
      throw new Error(`--out ${describeValue(out)} needs an existing parent folder`);
    return;
  }
  throw new Error(`--out ${describeValue(out)} already exists; choose a new file`);
}

async function sourceFiles(path: string): Promise<string[]> {
  const entry = await stat(path);
  if (entry.isFile()) return [path];
  if (!entry.isDirectory()) throw new Error(`${path}: expected a source file or folder`);
  return (await readdir(path, { withFileTypes: true }))
    .filter((child) => child.isFile() && ['.md', '.txt'].includes(extname(child.name)))
    .map((child) => child.name)
    .sort()
    .map((name) => join(path, name));
}

async function sourceDocuments(
  paths: string[],
  module: string | undefined,
): Promise<SourceDocument[]> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const redact = module === undefined ? undefined : await loadRedactor<string, unknown>(module);
  const documents: SourceDocument[] = [];
  for (const path of paths) {
    for (const file of await sourceFiles(path)) {
      const text = await documentText(file, decoder, redact);
      documents.push({ id: `source-${documents.length + 1}`, text });
    }
  }
  if (documents.length === 0)
    throw new Error('no source documents; give a file or a folder with .md or .txt files');
  return documents;
}

async function documentText(
  file: string,
  decoder: TextDecoder,
  redact: ((text: string) => unknown) | undefined,
): Promise<string> {
  const bytes = await readFile(file);
  let raw: string;
  try {
    raw = decoder.decode(bytes);
  } catch (cause) {
    throw new Error(`${file}: source must be UTF-8 text`, { cause });
  }
  let text: unknown = raw;
  if (redact !== undefined) {
    try {
      text = await redact(raw);
    } catch (cause) {
      throw new Error(`--redact failed for ${file}; check the redaction function`, { cause });
    }
  }
  if (typeof text !== 'string' || trimText(text) === '')
    throw new Error(
      `${file}: ${redact === undefined ? 'source' : '--redact result'} must be non-blank text`,
    );
  return text;
}

function warnTraceProblems(problems: readonly TraceProblem[], redact: boolean, io: Io): void {
  for (const { file, line, reason } of problems) {
    const location = line === undefined ? file : `${file}:${line}`;
    io.stderr(`evalmany: warning: ${location}: ${redact ? safeTraceReason(reason) : reason}\n`);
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
      ...DRAFT_OPTIONS,
      error: { type: 'boolean' },
      attribute: { type: 'string', multiple: true },
      'score-below': { type: 'string', multiple: true },
      input: { type: 'string' },
      output: { type: 'string' },
      limit: { type: 'string' },
    },
  });
  if (parsed.values.help) return 'help' as const;
  const { values, positionals } = parsed;
  const out = draftPath('from-traces', positionals, values);
  rejectEmpty('input', values.input);
  rejectEmpty('output', values.output);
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

function draftPath(
  command: 'from-traces' | 'generate',
  paths: readonly string[],
  values: { out?: string; redact?: string; 'no-redact'?: boolean; existing?: string },
): string {
  if (paths.length === 0) throw new UsageError(`cases ${command} needs at least one path`);
  const out = values.out;
  if (out === undefined || !['.yaml', '.yml', '.jsonl'].includes(extname(out))) {
    throw new UsageError(`--out must name a .yaml, .yml or .jsonl file, got ${describeValue(out)}`);
  }
  if ((values.redact === undefined) === (values['no-redact'] !== true)) {
    throw new UsageError('give exactly one of --redact <module> or --no-redact');
  }
  rejectEmpty('redact', values.redact);
  rejectEmpty('existing', values.existing);
  return out;
}

function rejectEmpty(name: string, value: string | undefined): void {
  if (value === '') throw new UsageError(`--${name} must not be empty, got ""`);
}

// These peers need not be installed when running the other CLI commands.
async function optionalPeer<T>(
  command: 'from-traces' | 'generate',
  peer: 'cases' | 'judge',
  load: () => Promise<T>,
): Promise<T> {
  try {
    return await load();
  } catch (error) {
    const missing = new RegExp(
      `Cannot find (?:package|module) ['"]@evalmany/${peer}(?:/[^'"]+)?['"]`,
    );
    if (
      (error as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND' &&
      missing.test(errorMessage(error))
    ) {
      throw new UsageError(
        `cases ${command} needs @evalmany/${peer}; install it with npm i @evalmany/${peer}`,
      );
    }
    throw error;
  }
}

async function loadRedactor<Input, Output = Input>(
  path: string,
): Promise<(value: Input) => Output | Promise<Output>> {
  const module: { default?: unknown } = await import(pathToFileURL(resolve(path)).href);
  if (typeof module.default !== 'function')
    throw new UsageError('--redact module must have a default function');
  return module.default as (value: Input) => Output | Promise<Output>;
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
    const { readYamlCases } = await import('@evalmany/cases/yaml');
    return readYamlCases(path);
  }
  if (extension === '.toml') {
    const { readTomlCases } = await import('@evalmany/cases/toml');
    return readTomlCases(path);
  }
  return readCases(path);
}
