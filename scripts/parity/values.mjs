// Properties over values: canonical JSON, the description of a value, the check of a value in an
// event, the nesting check, the text of a number, and the statistics.
import fc from 'fast-check';
import { passAtK, passHatK, rateDifference, wilson } from '../../packages/core/dist/esm/index.js';
import { eventProblem, nestsTooDeep } from '../../packages/core/dist/esm/json.js';
import { canonicalJson, describeValue } from '../../packages/core/dist/esm/util.js';
import { attempt, expectSame, reasonOf } from './check.mjs';
import { finiteNumber, fromWire, numberWire, specialNumber, text, value } from './wire.mjs';

/** Text of brackets, quotes and backslashes around the limit of 500 levels, and any text. */
const nestingText = fc.oneof(
  fc
    .tuple(
      fc.integer({ min: 480, max: 520 }),
      fc.array(fc.constantFrom('[', '{', ']', '}', '"', '\\', 'a', ',', ':', '\ud83d', '\u2028'), {
        maxLength: 40,
      }),
      fc.array(fc.constantFrom('[', '{', ']', '}', '"', '\\', 'a', '\ud83d\ude00', '\udc00'), {
        maxLength: 40,
      }),
      fc.constantFrom('[', '{'),
    )
    .map(([levels, head, tail, opener]) => head.join('') + opener.repeat(levels) + tail.join('')),
  text,
);

/** A number of passes and of trials: small ones, and as many as ten million. */
const counts = fc
  .tuple(
    fc.oneof(fc.integer({ min: 0, max: 50 }), fc.integer({ min: 0, max: 1e7 })),
    fc.double({ min: 0, max: 1, noNaN: true }),
  )
  .map(([n, fraction]) => ({ n, passes: Math.min(n, Math.floor(fraction * (n + 1))) }));

/** Valid `passes`, `n` and `k` for pass@k: mostly up to 200 trials, sometimes 1000, and the edges. */
const passK = fc
  .oneof(fc.integer({ min: 1, max: 200 }), fc.integer({ min: 1, max: 1000 }))
  .chain((n) =>
    fc.record({
      n: fc.constant(n),
      passes: fc.oneof(fc.integer({ min: 0, max: n }), fc.constantFrom(0, 1, n - 1, n)),
      k: fc.oneof(
        fc.integer({ min: 1, max: n }),
        fc.constantFrom(1, 2, n - 1, n).filter((k) => k >= 1 && k <= n),
      ),
    }),
  );

export function valueProperties(oracle) {
  const canonical = (floats) => ({
    name: `canonical JSON: the same text or the same refusal${floats ? ' (Python floats)' : ''}`,
    runs: floats ? 400 : 800,
    seed: floats ? 12 : 11,
    arbitrary: value(),
    async predicate(wire) {
      const ts = reasonOf(attempt(() => canonicalJson(fromWire(wire))));
      const py = reasonOf(await oracle.ask({ op: 'canonical', value: wire, floats }));
      expectSame(ts, py, `value ${JSON.stringify(wire)}`);
    },
  });

  const eventValue = (inside) => ({
    name: `value in an event: the same problem, ${inside} levels inside`,
    runs: 400,
    seed: 14,
    arbitrary: value(),
    async predicate(wire) {
      const ts = { ok: eventProblem(fromWire(wire), inside) ?? null };
      const py = await oracle.ask({ op: 'eventProblem', value: wire, inside });
      expectSame(ts, py, `value ${JSON.stringify(wire)}`);
    },
  });

  return [
    canonical(false),
    canonical(true),
    {
      name: 'description of a value: the same text',
      runs: 800,
      seed: 13,
      arbitrary: value(),
      async predicate(wire) {
        const ts = { ok: describeValue(fromWire(wire)) };
        const py = await oracle.ask({ op: 'describe', value: wire });
        expectSame(ts, py, `value ${JSON.stringify(wire)}`);
      },
    },
    ...[0, 1, 2, 3].map(eventValue),
    {
      name: 'nesting check: the same answer',
      runs: 400,
      seed: 15,
      arbitrary: nestingText,
      async predicate(input) {
        const py = await oracle.ask({ op: 'nestsTooDeep', text: input });
        expectSame({ ok: nestsTooDeep(input) }, py, `text of ${input.length} characters`);
      },
    },
    {
      name: 'text of a number: the same as String(number)',
      runs: 4000,
      seed: 16,
      arbitrary: fc.oneof(finiteNumber, specialNumber),
      async predicate(wire) {
        const number = fromWire(wire);
        const py = await oracle.ask({ op: 'jsNumber', value: numberWire(number) });
        expectSame({ ok: String(number) }, py, `number ${String(number)}`);
      },
    },
    {
      name: 'Wilson interval: the same bounds, bit for bit',
      runs: 800,
      seed: 17,
      arbitrary: counts,
      async predicate({ passes, n }) {
        const { low, high } = wilson(passes, n);
        const py = await oracle.ask({ op: 'wilson', passes, n });
        expectSame({ ok: [low, high] }, py, `${passes} of ${n}`);
      },
    },
    {
      name: 'pass@k and pass^k: the same values, bit for bit',
      runs: 1500,
      seed: 19,
      arbitrary: passK,
      async predicate({ passes, n, k }) {
        const py = await oracle.ask({ op: 'passK', passes, n, k });
        expectSame(
          { ok: [passAtK(passes, n, k), passHatK(passes, n, k)] },
          py,
          `${passes} of ${n}, k ${k}`,
        );
      },
    },
    {
      name: 'difference of two rates: the same, bit for bit',
      runs: 400,
      seed: 18,
      arbitrary: fc.tuple(
        counts.filter(({ n }) => n > 0),
        counts.filter(({ n }) => n > 0),
      ),
      async predicate([a, b]) {
        const { difference, low, high } = rateDifference(a, b);
        const py = await oracle.ask({
          op: 'rateDifference',
          a: [a.passes, a.n],
          b: [b.passes, b.n],
        });
        expectSame({ ok: [difference, low, high] }, py, `${JSON.stringify([a, b])}`);
      },
    },
  ];
}
