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
    errors: errors.map(errorRecord),
    note,
    annotations: test.annotations().map(({ type, message }) => `${type}: ${message}`),
    options: { concurrent: Boolean(concurrent), shuffle: Boolean(shuffle), retry, repeats },
  };
}

/**
 * The adapter puts the stack and the causes of a trial error after a blank line in the message.
 * Stack frames depend on the runtime and the file system: keep the other lines as `details`, and
 * whether a frame points at the subject's file (definitions.ts).
 */
function errorRecord({ name, message, trialkit }) {
  const [head, ...rest] = message.split('\n\n');
  if (rest.length === 0) return { name, message, trialkit };
  const lines = rest.join('\n\n').split('\n');
  const isFrame = (line) => /^\s+at /.test(line);
  return {
    name,
    message: head,
    trialkit,
    details: lines.filter((line) => !isFrame(line)).join('\n'),
    subjectFrame: lines.some((line) => isFrame(line) && line.includes('definitions.ts')),
  };
}
