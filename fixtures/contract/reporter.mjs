// A Vitest reporter for scripts/contract.mjs. Vitest's JSON reporter leaves out skip notes and
// annotations. This reporter writes, for each test: the state, the errors, the skip note, the
// annotations and the runner options. It also writes the errors outside the tests (for example,
// from a hook) by suite. It uses only reporter APIs that Vitest 4 and 5 both have.
import { writeFileSync } from 'node:fs';

export default class ContractReporter {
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
    writeFileSync(process.env.TRIALKIT_CONTRACT_REPORT, JSON.stringify({ tests, errors }));
  }
}

function record(test) {
  const { state, errors = [], note } = test.result();
  const { concurrent, shuffle, retry, repeats } = test.options;
  return {
    name: test.fullName,
    state,
    errors: errors.map(({ name, message, trialkit }) => ({ name, message, trialkit })),
    note,
    annotations: test.annotations().map(({ type, message }) => `${type}: ${message}`),
    options: { concurrent: Boolean(concurrent), shuffle: Boolean(shuffle), retry, repeats },
  };
}
