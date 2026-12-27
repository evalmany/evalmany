// A Vitest reporter for scripts/contract.mjs. Vitest's JSON reporter leaves out skip notes and
// annotations. This reporter writes, for each test: the state, the errors, the skip note, the
// annotations and the runner options. It also writes the errors outside the tests (for example,
// from a hook) by suite, and the lines that the tests printed. It uses only reporter APIs that
// Vitest 4 and 5 have. The report has the format that scripts/contract.mjs describes.
//
// In the abort run, the task prints a line that asks for the cancel of the run (a test cannot
// cancel a Vitest run), and the reporter cancels it, as Ctrl+C does.
import { writeFileSync } from 'node:fs';
import shared from '../shared.cjs';

const { causesOf } = shared;

/** The line that the test file of the abort run prints (abort/abort.eval.ts). */
const CANCEL_REQUEST = 'evalmany-contract: cancel the run';

export default class ContractReporter {
  #vitest;
  #output = [];

  onInit(vitest) {
    this.#vitest = vitest;
  }

  onUserConsoleLog({ content }) {
    this.#output.push(...content.trimEnd().split('\n'));
    if (content.includes(CANCEL_REQUEST)) this.#vitest.cancelCurrentRun('keyboard-input');
  }

  onTestRunEnd(testModules, unhandledErrors) {
    const tests = testModules.flatMap((testModule) =>
      Array.from(testModule.children.allTests(), record),
    );
    const errors = {};
    const add = (owner, list) => {
      if (list.length > 0) errors[owner] = list.map(({ name, message }) => `${name}: ${message}`);
    };
    add('unhandled', unhandledErrors);
    for (const testModule of testModules) {
      add(testModule.relativeModuleId, testModule.errors());
      for (const suite of testModule.children.allSuites()) add(suite.fullName, suite.errors());
    }
    const output = this.#output;
    writeFileSync(process.env.EVALMANY_CONTRACT_REPORT, JSON.stringify({ tests, errors, output }));
  }
}

function record(test) {
  const { state, errors = [], note } = test.result();
  const { concurrent, shuffle, retry, repeats } = test.options;
  return {
    name: test.fullName,
    state,
    errors: errors.map(({ name, message, stack, cause, evalmany }) => ({
      name,
      message,
      stack,
      causes: causesOf(cause),
      evalmany,
    })),
    note,
    annotations: test.annotations().map(({ type, message }) => `${type}: ${message}`),
    options: { concurrent: Boolean(concurrent), shuffle: Boolean(shuffle), retry, repeats },
  };
}
