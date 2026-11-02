// Values in the tagged form that oracle.py reads, and the generators of them. A generator makes
// the tagged form, and `fromWire` makes the JavaScript value of it, so that both languages get the
// same value from one source.
import fc from 'fast-check';
import { clip } from './check.mjs';

/** The JavaScript value of a tagged value. An integer (`$big`) is the double that it rounds to. */
export function fromWire(wire) {
  if (wire === null || typeof wire !== 'object') return wire;
  if (Array.isArray(wire)) return wire.map(fromWire);
  if ('$n' in wire) return { NaN: Number.NaN, Infinity, '-Infinity': -Infinity, '-0': -0 }[wire.$n];
  if ('$big' in wire) return Number(fromHex(wire.$big));
  return Object.fromEntries(wire.$o.map(([key, value]) => [key, fromWire(value)]));
}

/** The tagged form of a number: `-0` and the numbers that JSON cannot write get a tag. */
export function numberWire(value) {
  if (Object.is(value, -0)) return { $n: '-0' };
  if (Number.isNaN(value)) return { $n: 'NaN' };
  if (value === Number.POSITIVE_INFINITY) return { $n: 'Infinity' };
  if (value === Number.NEGATIVE_INFINITY) return { $n: '-Infinity' };
  return value;
}

const bigWire = (integer) => ({
  $big: integer < 0n ? `-${(-integer).toString(16)}` : integer.toString(16),
});

function fromHex(text) {
  return text.startsWith('-') ? -BigInt(`0x${text.slice(1)}`) : BigInt(`0x${text}`);
}

/** A value as a person reads it in a failure. */
export function show(value) {
  return clip(fc.stringify(value), 600);
}

// --- text -----------------------------------------------------------------------------------

const ODD_CHARACTERS = [
  '\u0000',
  '\u0001',
  '\u0008',
  '\u0009',
  '\u000a',
  '\u000c',
  '\u000d',
  '\u001f',
  '\u007f',
  '\u0085',
  '\u00a0',
  '\u2028',
  '\u2029',
  '\ufeff',
  '\ufffd',
  '\uffff',
  '\ue000',
  '"',
  '\\',
  '/',
  '\ud800',
  '\udbff',
  '\udc00',
  '\udfff',
  '\ud83d\ude00',
  '\ud83d',
  '\ude00',
  'é',
  'e\u0301',
  '€',
  '\u0000NaN',
  '\u0000Infinity',
  '\u0000-Infinity',
  '\u0000-0',
  '\uff01',
  '\u{1f600}',
  '\u{20000}',
];

const piece = fc.oneof(
  { weight: 4, arbitrary: fc.string({ unit: 'grapheme-ascii', maxLength: 6 }) },
  { weight: 3, arbitrary: fc.constantFrom(...ODD_CHARACTERS) },
  { weight: 1, arbitrary: fc.string({ unit: 'binary', maxLength: 4 }) },
);

/** Text with lone surrogates, control characters and other odd code points. */
export const text = fc.array(piece, { maxLength: 8 }).map((parts) => parts.join(''));

/** Text with no lone surrogate. */
export const wellFormedText = text.filter((value) => value.isWellFormed());

// --- numbers --------------------------------------------------------------------------------

const ODD_NUMBERS = [
  0,
  -0,
  1,
  -1,
  0.1,
  0.5,
  1e21,
  1e-7,
  1e-6,
  123456789012345680000,
  9007199254740991,
  9007199254740992,
  2 ** 64,
  5e-324,
  1.7976931348623157e308,
  2.2250738585072014e-308,
  1e20,
  1e22,
  100,
  1.5,
  -1e21,
  4.35,
  0.07,
  1 / 3,
  2 / 3,
  1e300,
  123e-20,
];

/** A finite double. */
export const finiteNumber = fc
  .oneof(
    { weight: 3, arbitrary: fc.double({ noNaN: true, noDefaultInfinity: true }) },
    { weight: 2, arbitrary: fc.integer({ min: -1e6, max: 1e6 }) },
    { weight: 1, arbitrary: fc.constantFrom(...ODD_NUMBERS) },
    {
      weight: 1,
      arbitrary: fc
        .tuple(fc.integer({ min: 1, max: 999999 }), fc.integer({ min: -30, max: 30 }))
        .map(([digits, exponent]) => Number(`${digits}e${exponent}`)),
    },
  )
  .map(numberWire);

const POWERS = [53n, 63n, 64n, 70n, 1023n, 1024n, 1100n].flatMap((bits) => [
  2n ** bits,
  2n ** bits + 1n,
  2n ** bits - 1n,
]);
const DECIMAL_POWERS = [21n, 22n, 23n, 308n, 309n, 400n, 4299n, 4300n, 4301n, 5000n].map(
  (digits) => 10n ** digits,
);
const EDGE_INTEGERS = [...POWERS, ...DECIMAL_POWERS].flatMap((integer) => [integer, -integer]);

/** An integer: a Python `int`, and the double that it rounds to in JavaScript. */
export const integer = fc
  .oneof(
    { weight: 2, arbitrary: fc.bigInt({ min: -(2n ** 70n), max: 2n ** 70n }) },
    { weight: 2, arbitrary: fc.constantFrom(...EDGE_INTEGERS) },
  )
  .map(bigWire);

/** A number that JSON cannot write: `NaN` or an infinity. */
export const specialNumber = fc.constantFrom('NaN', 'Infinity', '-Infinity').map(($n) => ({ $n }));

/** A number: a finite double, an integer, or a number that JSON cannot write. */
export const anyNumber = fc.oneof(
  { weight: 6, arbitrary: finiteNumber },
  { weight: 2, arbitrary: integer },
  { weight: 1, arbitrary: specialNumber },
);

// --- values ---------------------------------------------------------------------------------

const ODD_KEYS = [
  '',
  'a',
  'b',
  'A',
  '0',
  '1',
  '2',
  '10',
  '01',
  '-1',
  '1.5',
  '4294967294',
  '4294967295',
  '9007199254740993',
  '__proto__',
  'constructor',
  'toString',
  '\u0000',
  '\ud800',
  '\udfff',
  '\ud83d\ude00',
  '\uff01',
  '\u{1f600}',
  '\ue000',
  'é',
  'e\u0301',
  '$n',
  '$o',
  'aa',
  'ab',
];

/** An object key. */
export const key = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom(...ODD_KEYS) },
  { weight: 2, arbitrary: text },
);

/**
 * A JSON-like value in the tagged form: null, booleans, numbers, strings, arrays and objects of up
 * to `maxDepth` levels. `numbers`, `strings` and `keys` choose the parts.
 */
export function value({ numbers = anyNumber, strings = text, keys = key, maxDepth = 4 } = {}) {
  return fc.letrec((tie) => ({
    value: fc.oneof(
      { depthSize: 'small', maxDepth },
      { weight: 3, arbitrary: tie('leaf') },
      { weight: 1, arbitrary: tie('array') },
      { weight: 1, arbitrary: tie('object') },
    ),
    leaf: fc.oneof(fc.constant(null), fc.boolean(), numbers, strings),
    array: fc.array(tie('value'), { maxLength: 4 }),
    object: fc.array(fc.tuple(keys, tie('value')), { maxLength: 4 }).map(($o) => ({ $o })),
  })).value;
}

/** A value of `levels` levels of arrays or of objects, the innermost one empty. */
export function nested(levels, of) {
  let result = of === 'arrays' ? [] : { $o: [] };
  for (let level = 1; level < levels; level++) {
    result = of === 'arrays' ? [result] : { $o: [['k', result]] };
  }
  return result;
}
