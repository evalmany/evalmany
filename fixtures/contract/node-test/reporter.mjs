// A node:test reporter for scripts/contract.mjs. For each test it writes the state, the errors, the
// skip note and the diagnostics (the adapter writes the trial counts and its warnings with
// `t.diagnostic`). It also writes the errors outside the tests (a failed hook fails its suite), and
// the lines that the tests printed. The report has the format that scripts/contract.mjs describes.
// node:test leaves out the tests that a name pattern drops.
import { writeFileSync } from 'node:fs';

export default async function* reporter(source) {
  const collector = new Collector();
  for await (const event of source) collector.add(event);
  const { tests, errors, output } = collector;
  writeFileSync(process.env.TRIALKIT_CONTRACT_REPORT, JSON.stringify({ tests, errors, output }));
  yield `${tests.length} tests\n`;
}

/**
 * The events of a test come in order: start, pass or fail, then its diagnostics. A suite is at
 * nesting 0 and its tests are at nesting 1, in each file.
 */
class Collector {
  tests = [];
  errors = {};
  output = [];
  #names = new Map(); // the names of the suites and tests that started, by file and nesting
  #last = new Map(); // the last test of each file and nesting, which the diagnostics follow

  add({ type, data }) {
    if (type === 'test:stdout') this.output.push(...data.message.trimEnd().split('\n'));
    if (data.file === undefined) return; // the summary of the run
    if (type === 'test:start') {
      const path = this.#names.get(data.file) ?? [];
      path[data.nesting] = data.name;
      this.#names.set(data.file, path);
    } else if (type === 'test:pass' || type === 'test:fail') {
      if (data.nesting === 0) this.#suiteResult(data);
      else this.#testResult(type, data);
    } else if (type === 'test:diagnostic' && data.nesting > 0) {
      this.#last.get(`${data.file}:${data.nesting}`)?.annotations.push(annotation(data.message));
    }
  }

  #testResult(type, data) {
    const failure = data.details.error;
    const test = {
      name: [...this.#names.get(data.file).slice(0, data.nesting), data.name].join(' > '),
      state: stateOf(type, data),
      errors: failure === undefined ? [] : [original(failure)],
      note: typeof data.skip === 'string' ? data.skip : undefined,
      annotations: [],
    };
    this.tests.push(test);
    this.#last.set(`${data.file}:${data.nesting}`, test);
  }

  /** A suite fails when its tests fail. Anything else (a hook, for example) is outside the tests. */
  #suiteResult(data) {
    const failure = data.details.error;
    if (failure === undefined || failure.failureType === 'subtestsFailed') return;
    const { name, message } = original(failure);
    this.errors[data.name] = [...(this.errors[data.name] ?? []), `${name}: ${message}`];
  }
}

/** The trial counts, which the adapter writes as a bare diagnostic, are the `trials` annotation. */
function annotation(message) {
  if (message.startsWith('logs:\n')) return `logs: ${message.slice(6)}`;
  return /^\d+\/\d+ trials passed/.test(message) ? `trials: ${message}` : message;
}

/** The state of a test that ended: `failed`, `skipped` or `passed`. */
function stateOf(type, data) {
  if (type === 'test:fail') return 'failed';
  return data.skip === undefined ? 'passed' : 'skipped';
}

/** node:test wraps the error that a test or hook threw, and keeps it as the cause. */
function original(failure) {
  const error = failure.cause ?? failure;
  if (typeof error !== 'object') return { name: 'Error', message: String(error) };
  return {
    name: error.name,
    message: error.message,
    stack: error.stack,
    causes: causesOf(error.cause),
    trialkit: error.trialkit,
  };
}

/** The causes of an error, as `<name>: <message>`, the nearest first. */
function causesOf(cause) {
  const causes = [];
  for (let next = cause; next && causes.length < 5; next = next.cause) {
    causes.push(`${next.name}: ${next.message}`);
  }
  return causes;
}
