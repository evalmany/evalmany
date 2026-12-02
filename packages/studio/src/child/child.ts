import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { casesFromRows, type EvalCase, runEval } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { canonicalJson, describeValue, errorMessage, isPlainObject } from '@trialkit/core/util';
import { isStudio } from '../brand.js';
import type { StudioDefinition, StudioTestDefinition } from '../index.js';
import {
  type ChildLine,
  type JsonObject,
  type LoadValue,
  parseRequest,
  type ResultValue,
  type RunValue,
  type StudioRequest,
} from '../protocol.js';
import { resolveRunOptions } from './options.js';
import { runTestFile } from './runner.js';

// Keep the protocol's own writer before redirecting app output, including import-time output.
const protocolWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;

function writeLine(line: ChildLine): Promise<void> {
  const { promise, resolve: resolveWrite, reject } = Promise.withResolvers<void>();
  protocolWrite(`${JSON.stringify(line)}\n`, (error) => {
    if (error) reject(error);
    else resolveWrite();
  });
  return promise;
}

/** Announces the validated run limit before any events. */
async function announceTimeout({
  runTimeoutMs,
}: ReturnType<typeof resolveRunOptions>): Promise<void> {
  await writeLine({ type: 'timeout', ms: runTimeoutMs });
}

/** Read only LF-delimited lines: U+2028 and U+2029 can occur inside JSON strings. */
function readRequest(signal: AbortController): Promise<string> {
  const { promise, resolve: resolveRequest, reject } = Promise.withResolvers<string>();
  let buffer = '';
  let received = false;
  const line = (text: string) => {
    const content = text.endsWith('\r') ? text.slice(0, -1) : text;
    if (!received) {
      received = true;
      resolveRequest(content);
      return;
    }
    try {
      const value: unknown = JSON.parse(content);
      if (isPlainObject(value)) {
        const { action } = value;
        if (action === 'abort' && Object.keys(value).length === 1) signal.abort();
      }
    } catch {
      // Only the first line is a request. Ignore any later line that is not an abort.
    }
  };
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk;
    let end = buffer.indexOf('\n');
    while (end !== -1) {
      line(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      end = buffer.indexOf('\n');
    }
  });
  process.stdin.on('end', () => {
    if (buffer !== '') line(buffer);
    if (!received) reject(new TypeError('request line is missing'));
    signal.abort();
  });
  process.stdin.on('error', reject);
  return promise;
}

type Definition =
  | StudioDefinition<JsonObject, unknown, unknown, unknown>
  | StudioTestDefinition<JsonObject>;

function configObject(value: unknown, name: string): JsonObject {
  if (!isPlainObject(value)) {
    throw new TypeError(`${name} must be a JSON object, got ${describeValue(value)}`);
  }
  // Validate with canonical JSON, but keep the caller's key order in the snapshot, as core does.
  canonicalJson(value);
  const text = JSON.stringify(value);
  const snapshot: unknown = text === undefined ? undefined : JSON.parse(text);
  if (!isPlainObject(snapshot)) {
    throw new TypeError(`${name} must be a JSON object, got ${describeValue(snapshot)}`);
  }
  return snapshot;
}

async function load(definition: Definition): Promise<LoadValue> {
  const config = configObject(await definition.config.load(), 'config.load result');
  const working = structuredClone(config);
  let labels: Record<string, string> | undefined;
  try {
    labels = resolveRunOptions(
      definition.runOptions === undefined ? {} : definition.runOptions(working),
      { test: definition.test !== undefined },
    ).labels;
  } catch {
    // Unknown identity forbids reuse. The run action reports the options error.
  }
  if (definition.test !== undefined) {
    const cases = definition.cases
      ? (casesFromRows(await definition.cases.load(), { source: 'cases.load' }) as (EvalCase<
          unknown,
          unknown
        > &
          JsonObject)[])
      : [];
    return {
      evalName: '',
      config,
      ...(labels !== undefined && { labels }),
      cases,
      casesEditable: definition.cases?.save !== undefined,
      casesFromRun: definition.cases === undefined,
      policy: null,
      scorers: [],
    };
  }
  const evaluation = definition.eval(working);
  const rows = definition.cases ? await definition.cases.load() : evaluation.dataset.cases;
  // The core validator returns new JSON-compatible objects, not the original rows.
  const cases = casesFromRows(rows, { source: 'cases.load' }) as (EvalCase<unknown, unknown> &
    JsonObject)[];
  return {
    evalName: evaluation.name,
    config,
    ...(labels !== undefined && { labels }),
    cases,
    casesEditable: definition.cases?.save !== undefined,
    policy: {
      trials: evaluation.trials ?? 1,
      verdict: evaluation.verdict ?? 'all',
      earlyStop: evaluation.earlyStop ?? true,
      errorRetries: evaluation.errorRetries ?? 0,
    },
    scorers: evaluation.scorers.map(({ name, version }) => ({ name, version })),
  };
}

async function run(
  definition: Definition,
  request: Extract<StudioRequest, { action: 'run' }>,
  signal: AbortSignal,
  studioFile: string,
): Promise<RunValue> {
  const config = configObject(request.config, 'request.config');
  const cases =
    request.casesFromRun && request.cases.length === 0
      ? []
      : casesFromRows(request.cases, { source: 'request.cases' });
  if (definition.test !== undefined) {
    return runTest(definition, request, signal, studioFile, config, cases);
  }
  if (request.casesFromRun) throw new TypeError('request.casesFromRun needs a test file');
  const evaluation = definition.eval(config);
  const options = resolveRunOptions(
    definition.runOptions === undefined ? {} : definition.runOptions(config),
  );
  await announceTimeout(options);
  const result = await runEval(
    { ...evaluation, dataset: { ...evaluation.dataset, cases }, trials: request.trials },
    {
      ...options,
      config,
      signal,
      reporters: [
        jsonlFile({ dir: request.dir }),
        { onEvent: (event) => writeLine({ type: 'event', event }) },
      ],
    },
  );
  const failure = result.reporterErrors[0];
  if (failure !== undefined)
    throw new Error(`studio reporter failed: ${failure.name}: ${failure.message}`);
  // jsonlFile owns its filename convention; locate the unique run id rather than duplicate it.
  const file = (await readdir(request.dir)).find((name) => name.endsWith(`.${result.runId}.jsonl`));
  if (file === undefined) throw new Error(`run ${result.runId} has no JSON Lines file`);
  return { runId: result.runId, file: join(request.dir, file) };
}

async function runTest(
  definition: StudioTestDefinition<JsonObject>,
  request: Extract<StudioRequest, { action: 'run' }>,
  signal: AbortSignal,
  studioFile: string,
  config: JsonObject,
  cases: EvalCase<unknown, unknown>[],
): Promise<RunValue> {
  if (Boolean(request.casesFromRun) !== (definition.cases === undefined)) {
    throw new TypeError('request.casesFromRun must match the test case source');
  }
  if (!request.casesFromRun && request.allCases === undefined) {
    throw new TypeError('request.allCases is required for a test file with a case source');
  }
  const allCases = request.casesFromRun
    ? []
    : casesFromRows(request.allCases, { source: 'request.allCases' });
  if (!request.casesFromRun) {
    const rows = new Map(allCases.map((row) => [row.id, canonicalJson(row)]));
    for (const row of cases) {
      if (rows.get(row.id) !== canonicalJson(row)) {
        throw new TypeError(`request.allCases must contain selected case ${describeValue(row.id)}`);
      }
    }
  }
  const options = resolveRunOptions(
    definition.runOptions === undefined ? {} : definition.runOptions(config),
    { test: true },
  );
  await announceTimeout(options);
  return runTestFile({
    test: definition.test,
    studioFile,
    request: { ...request, config },
    cases,
    allCases,
    options,
    signal,
    emit: (event) => writeLine({ type: 'event', event }),
  });
}

async function save(
  definition: Definition,
  request: Extract<StudioRequest, { action: 'save' }>,
): Promise<{ saved: true }> {
  if (request.target === 'config') {
    const next = configObject(request.next, 'request.next');
    const loaded = configObject(request.loaded, 'request.loaded');
    await definition.config.save(next, { loaded });
  } else {
    if (!definition.cases?.save) throw new TypeError('cases.save is not available');
    const next = casesFromRows(request.next, { source: 'request.next' });
    const loaded = casesFromRows(request.loaded, { source: 'request.loaded' });
    await definition.cases.save(next, { loaded });
  }
  return { saved: true };
}

async function execute(
  definition: Definition,
  request: StudioRequest,
  signal: AbortSignal,
  studioFile: string,
): Promise<ResultValue> {
  switch (request.action) {
    case 'load':
      return load(definition);
    case 'run':
      return run(definition, request, signal, studioFile);
    case 'save':
      return save(definition, request);
  }
}

function errorName(error: unknown): string {
  try {
    if (
      typeof error === 'object' &&
      error !== null &&
      'name' in error &&
      typeof error.name === 'string'
    ) {
      return error.name;
    }
  } catch {
    // An untrusted getter or proxy can throw while its name is read.
  }
  return 'Error';
}

async function main(): Promise<void> {
  const abort = new AbortController();
  const requestLine = readRequest(abort);
  try {
    const studioFile = process.argv[2];
    if (!studioFile) throw new TypeError('studio file path is required');
    const request = parseRequest(await requestLine);
    // The studio file is selected by the user at runtime, after stdout has been redirected.
    const imported: unknown = await import(pathToFileURL(resolve(studioFile)).href);
    const { default: value } = isPlainObject(imported) ? imported : {};
    if (!isStudio(value)) {
      throw new TypeError(
        `studio file must default-export a value returned by studio(); another copy of @trialkit/studio can also cause this error (child: ${import.meta.url}, file: ${pathToFileURL(resolve(studioFile)).href})`,
      );
    }
    const result = await execute(value as Definition, request, abort.signal, resolve(studioFile));
    await writeLine({ type: 'result', ok: true, value: result });
    process.exit(0);
  } catch (error) {
    await writeLine({
      type: 'result',
      ok: false,
      error: { name: errorName(error), message: errorMessage(error) },
    });
    process.exit(1);
  }
}

void main();
