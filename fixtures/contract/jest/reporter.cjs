// A Jest reporter for scripts/contract.mjs. For each test it writes the state, the errors, the skip
// note and the warnings. Jest has no skip at run time and no annotations, so the adapter prints a
// line on the console for a note or a warning, and the line starts with the name of the test. The
// reporter takes the lines from the console output of the test file. It also writes the errors
// outside the tests: Jest fails the test file for an error in `afterAll`, not a suite. The report
// has the format that scripts/contract.mjs describes.
const { writeFileSync } = require('node:fs');
const { basename } = require('node:path');

const STATES = { passed: 'passed', failed: 'failed' };

module.exports = class ContractReporter {
  tests = [];
  errors = {};

  // The result of a test file has its console output here. The results of the run do not.
  onTestFileResult(_test, file) {
    const output = file.console ?? [];
    this.tests.push(...file.testResults.map((result) => record(result, output)));
    if (file.testExecError) {
      this.errors[basename(file.testFilePath)] = [headline(file.testExecError)];
    }
  }

  onRunComplete() {
    const { tests, errors } = this;
    writeFileSync(process.env.TRIALKIT_CONTRACT_REPORT, JSON.stringify({ tests, errors }));
  }
};

function record(result, output) {
  const name = [...result.ancestorTitles, result.title].join(' > ');
  const prefix = `${name}: `;
  const lines = output
    .filter(({ message }) => message.startsWith(prefix))
    .map(({ type, message }) => ({ type, text: message.slice(prefix.length) }));
  return {
    name,
    state: STATES[result.status] ?? 'skipped',
    errors: result.failureDetails.map((detail, i) => errorOf(detail, result.failureMessages[i])),
    // The adapter prints `skipped (<note>)` for a case that did not run, and warns on `console.warn`.
    note: lines
      .filter(({ type }) => type === 'info')
      .map(({ text }) => /^skipped \((.*)\)$/s.exec(text)?.[1])
      .find((note) => note !== undefined),
    annotations: lines.filter(({ type }) => type === 'warn').map(({ text }) => `warning: ${text}`),
  };
}

/**
 * With --runInBand, a failure detail is a copy of the error that the test threw, with its own
 * properties (the message, and the name when the thrower set it). Otherwise the name starts the
 * formatted failure.
 */
function errorOf(detail, formatted) {
  if (typeof detail !== 'object' || detail === null) {
    return { name: 'Error', message: String(detail) };
  }
  const name = detail.name ?? /^(\w+): /.exec(formatted)?.[1] ?? 'Error';
  return { name, message: detail.message, trialkit: detail.trialkit };
}

/** The error without its stack frames. */
function headline({ stack, message }) {
  return (stack || message).split(/\n\s+at /)[0].trim();
}
