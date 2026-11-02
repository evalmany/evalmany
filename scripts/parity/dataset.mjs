// Property: a dataset has one hash in both languages, and one canonical text of the cases that the
// hash covers. A mark or a field that is `null` counts as not given in both.
import fc from 'fast-check';
import { canonicalCases, datasetHash } from '../../packages/core/dist/esm/hash.js';
import { expectSame, reasonOf } from './check.mjs';
import { anyNumber, finiteNumber, fromWire, key, value, wellFormedText } from './wire.mjs';

const notEmpty = wellFormedText.filter((text) => text !== '');
const optional = (arbitrary) => fc.oneof(fc.constant(undefined), fc.constant(null), arbitrary);
const metadataValue = fc.oneof(wellFormedText, finiteNumber, fc.boolean());

const caseOf = fc.record({
  input: value({ numbers: anyNumber, strings: wellFormedText, keys: key, maxDepth: 3 }),
  expected: optional(value({ numbers: finiteNumber, strings: wellFormedText, maxDepth: 3 })),
  tags: optional(fc.array(wellFormedText, { maxLength: 3 })),
  metadata: optional(
    fc.array(fc.tuple(wellFormedText, metadataValue), { maxLength: 3 }).map(($o) => ({ $o })),
  ),
  skip: optional(notEmpty),
  xfail: optional(notEmpty),
});

/** Cases with an id each, and only the fields that are not `undefined`. */
const cases = fc.array(caseOf, { minLength: 1, maxLength: 4 }).map((list) =>
  list.map((fields, index) => ({
    id: `case-${index}`,
    ...Object.fromEntries(Object.entries(fields).filter(([, field]) => field !== undefined)),
  })),
);

/** The cases of the tagged form as JavaScript sees them. */
const fromWireCases = (wire) =>
  wire.map(({ id, ...fields }) => ({
    id,
    ...Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, fromWire(field)])),
  }));

export function datasetProperties(oracle) {
  return [false, true].map((floats) => ({
    name: `dataset hash: the same hash and canonical text${floats ? ' (Python floats)' : ''}`,
    runs: floats ? 150 : 350,
    seed: floats ? 2 : 1,
    arbitrary: cases,
    async predicate(wire) {
      const dataset = { cases: fromWireCases(wire) };
      const ts = reasonOf(
        await datasetHash(dataset).then(
          (hash) => ({ ok: { hash, canonical: canonicalCases(dataset) } }),
          (error) => ({ err: `${error.name}: ${error.message}` }),
        ),
      );
      const py = reasonOf(await oracle.ask({ op: 'dataset', cases: wire, floats }));
      expectSame(ts, py, `cases ${JSON.stringify(wire)}`);
    },
  }));
}
