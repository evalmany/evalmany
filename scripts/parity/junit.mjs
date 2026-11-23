// Property: the JUnit reporter of each language writes the same XML bytes for the events of a run:
// odd text in every field, durations whose sum is not binary-exact, errors with causes, logs, set
// checks, and runs that stopped early. The events are those of `histories.mjs`.
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { junitFile } from '../../packages/report-junit/dist/esm/index.js';
import { firstDifference, okOf } from './check.mjs';
import { runArbitrary, runEvents } from './histories.mjs';
import { text } from './wire.mjs';

const names = text.filter((name) => name !== '');
const run = runArbitrary({
  words: text,
  evalName: names,
  caseIds: fc.uniqueArray(names, { minLength: 1, maxLength: 4 }),
}).map((chosen) => ({ ...chosen, complete: true }));

export function junitProperties(oracle, { directory }) {
  let counter = 0;
  return [
    {
      name: 'JUnit reporter: the same XML bytes',
      runs: 150,
      seed: 20261121,
      arbitrary: run,
      async predicate(chosen) {
        // The reporters get the events as JSON gives them: no `undefined`, and the same text.
        const events = JSON.parse(JSON.stringify(runEvents(chosen, { runId: 'run-1', day: 1 })));
        const path = join(directory, `junit-${counter++}.xml`);
        try {
          const reporter = junitFile({ path });
          for (const event of events) await reporter.onEvent(event);
          const ts = readFileSync(path);
          const py = Buffer.from(okOf(await oracle.ask({ op: 'junit', events })), 'base64');
          if (!ts.equals(py)) {
            const difference = firstDifference(ts.toString('utf8'), py.toString('utf8'));
            throw new Error(`the XML differs at ${difference}`);
          }
        } finally {
          rmSync(path, { force: true });
        }
      },
    },
  ];
}
