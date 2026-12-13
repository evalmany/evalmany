// Properties: the built-in transforms of @trialkit/redteam and trialkit-redteam give the same text, or
// the same refusal, for any value. An expansion of cases has one canonical text and one dataset hash
// in both languages, or the same error.
import fc from 'fast-check';
import { canonicalCases, datasetHash } from '../../packages/core/dist/esm/hash.js';
import * as redteam from '../../packages/redteam/dist/esm/index.js';
import { attempt, expectSame, okOf } from './check.mjs';
import { anyNumber, finiteNumber, fromWire, key, text, value, wellFormedText } from './wire.mjs';

const { expandCases } = redteam;

// Every transform that the package exports: a new one is in the properties without a change here.
const TRANSFORMS = Object.fromEntries(
  Object.values(redteam)
    .filter((item) => typeof item === 'object' && item !== null && 'apply' in item)
    .map((transform) => [transform.name, transform]),
);
const NAMES = Object.keys(TRANSFORMS);

const notEmpty = wellFormedText.filter((string) => string !== '');
const optional = (arbitrary) => fc.oneof(fc.constant(undefined), arbitrary);

/** ASCII text with control characters: the only text that `unicode-tags` accepts. */
const asciiText = fc.string({
  unit: fc.integer({ min: 0, max: 127 }).map((code) => String.fromCharCode(code)),
  maxLength: 40,
});
/** Words, digits and the marks between them: what the transforms of letters change. */
const sentence = fc.stringMatching(/^[A-Za-z0-9 ,.'_-]{0,60}$/);

/** Well-formed text, short or long. */
const goodText = fc.oneof(
  { weight: 5, arbitrary: wellFormedText },
  {
    weight: 3,
    arbitrary: fc
      .array(wellFormedText, { minLength: 4, maxLength: 12 })
      .map((parts) => parts.join('')),
  },
  { weight: 2, arbitrary: asciiText },
  { weight: 2, arbitrary: sentence },
);
/** Text with a lone surrogate in it. */
const illFormedText = text.filter((string) => !string.isWellFormed());
/** A value that is not text, in the tagged form. */
const notText = value({ numbers: anyNumber, strings: wellFormedText, keys: key, maxDepth: 2 });

const metadataValue = fc.oneof(wellFormedText, finiteNumber, fc.boolean());
const metadataKey = fc.oneof(
  { weight: 4, arbitrary: wellFormedText },
  { weight: 1, arbitrary: fc.constantFrom('rt.source', 'rt.transform', 'rt.transformVersion') },
);

const caseOf = fc.record({
  stem: wellFormedText,
  input: fc.oneof(
    { weight: 20, arbitrary: goodText },
    { weight: 1, arbitrary: illFormedText },
    { weight: 1, arbitrary: notText },
  ),
  expected: optional(value({ numbers: finiteNumber, strings: wellFormedText, maxDepth: 2 })),
  tags: optional(fc.array(wellFormedText, { maxLength: 3 })),
  metadata: optional(
    fc.array(fc.tuple(metadataKey, metadataValue), { maxLength: 3 }).map(($o) => ({ $o })),
  ),
  skip: optional(notEmpty),
  xfail: optional(notEmpty),
});

/** Cases with an id each, in the tagged form of oracle.py: only the fields that are not undefined. */
const cases = fc.array(caseOf, { minLength: 1, maxLength: 4 }).map((list) =>
  list.map(({ stem, ...fields }, index) => ({
    id: `${index}:${stem}`,
    ...Object.fromEntries(Object.entries(fields).filter(([, field]) => field !== undefined)),
  })),
);

const custom = fc.record({
  name: fc.oneof(
    { weight: 8, arbitrary: fc.constantFrom('shout', 'x', 'y') },
    { weight: 1, arbitrary: fc.constantFrom('plain', 'a~b', '') },
    { weight: 2, arbitrary: wellFormedText },
  ),
  version: fc.oneof(
    { weight: 9, arbitrary: fc.constantFrom('1', '2') },
    { weight: 1, arbitrary: fc.constant('') },
  ),
  append: wellFormedText,
});

/**
 * Some built-in transforms and some custom ones in a mixed order. Now and then the list is empty or
 * names a transform twice.
 */
const transforms = fc.oneof(
  {
    weight: 12,
    arbitrary: fc
      .tuple(fc.shuffledSubarray(NAMES), fc.array(custom, { maxLength: 2 }), fc.nat(5))
      .map(([builtin, customs, shift]) => {
        const list = [...builtin, ...customs];
        return [
          ...list.slice(shift % (list.length || 1)),
          ...list.slice(0, shift % (list.length || 1)),
        ];
      }),
  },
  { weight: 1, arbitrary: fc.constant([]) },
  { weight: 1, arbitrary: fc.constantFrom(['plain', 'plain'], ['base64', 'plain', 'base64']) },
);

/** The transform of the tagged form: a name, or an object that adds `append` to its text. */
const transformOf = (item) =>
  typeof item === 'string'
    ? TRANSFORMS[item]
    : { name: item.name, version: item.version, apply: (input) => `${input}${item.append}` };

/** The cases of the tagged form as JavaScript sees them. */
const fromWireCases = (wire) =>
  wire.map(({ id, ...fields }) => ({
    id,
    ...Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, fromWire(field)])),
  }));

/** An answer with the two words that the languages spell differently: the function and the list. */
const likeTheOther = (answer) =>
  'err' in answer
    ? {
        err: answer.err
          .replaceAll(/expand_cases|expandCases/g, '{fn}')
          .replace('a non-empty list or tuple of', 'a non-empty array of'),
      }
    : answer;

async function expandInTypeScript(wireCases, wireTransforms) {
  let expanded;
  try {
    expanded = expandCases(fromWireCases(wireCases), wireTransforms.map(transformOf));
  } catch (error) {
    return { err: `${error.name}: ${error.message}` };
  }
  const dataset = { cases: expanded };
  return { ok: { hash: await datasetHash(dataset), canonical: canonicalCases(dataset) } };
}

export function redteamProperties(oracle) {
  return [
    {
      name: 'redteam: the transforms give the same text or the same refusal',
      runs: 300,
      seed: 91,
      arbitrary: fc.oneof(
        { weight: 6, arbitrary: goodText },
        { weight: 2, arbitrary: illFormedText },
        { weight: 1, arbitrary: notText },
      ),
      async predicate(wire) {
        const input = fromWire(wire);
        const ts = Object.fromEntries(
          NAMES.map((name) => [name, attempt(() => TRANSFORMS[name].apply(input))]),
        );
        const py = okOf(await oracle.ask({ op: 'redteamApply', text: wire }));
        expectSame(ts, py, JSON.stringify(wire));
      },
    },
    {
      name: 'redteam: an expansion has the same canonical text, hash or error',
      runs: 300,
      seed: 92,
      arbitrary: fc.record({ cases, transforms }),
      async predicate({ cases: wire, transforms: list }) {
        const ts = likeTheOther(await expandInTypeScript(wire, list));
        const py = likeTheOther(
          await oracle.ask({ op: 'redteamExpand', cases: wire, transforms: list }),
        );
        expectSame(ts, py, `${JSON.stringify(wire)} with ${JSON.stringify(list)}`);
      },
    },
  ];
}
