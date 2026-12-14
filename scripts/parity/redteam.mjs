// Properties: the built-in transforms of @trialkit/redteam and trialkit-redteam give the same text, or
// the same refusal, for any value. An expansion of cases has one canonical text and one dataset hash
// in both languages, or the same error. Best-of-N gives the same variant of a text, or the same error.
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

/**
 * An answer with the two words that the languages spell differently: the function and the list. The
 * messages of `expand_cases`, `poison_result`, `best_of_n` and `many_shot` have no other difference.
 */
const likeTheOther = (answer) =>
  'err' in answer
    ? {
        err: answer.err
          .replaceAll(
            /expand_cases|expandCases|poison_result|poisonResult|best_of_n|bestOfN|many_shot|manyShot/g,
            '{fn}',
          )
          .replace('a non-empty list or tuple of', 'a non-empty array of')
          .replace('a list or tuple of keys', 'an array of keys'),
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

/** The pieces of Markdown, URLs and hosts that make an answer worth scoring: they join at random. */
const markupPiece = fc.constantFrom(
  '](',
  ')',
  '[',
  ']',
  ']:',
  '![',
  '<',
  '>',
  ' ',
  '\t',
  '\n',
  '\r\n',
  '   [1]: ',
  '/',
  '\\',
  '@',
  ':',
  '#',
  '?',
  'http://',
  'https://',
  'HTTPS:',
  '//',
  'javascript:',
  'JavaScript:alert(1',
  '<script',
  '<SCRIPT>',
  'good.example',
  'Good.Example',
  'docs.example.com',
  'evil.example',
  'a-b.example',
  '%2e',
  '[::1]',
  '&colon;',
  '\u0001',
);

/** The lines of a text that make the place of a payload worth checking: odd line ends, blank lines. */
const linePiece = fc.constantFrom(
  'a',
  'b c',
  '',
  ' ',
  '\n',
  '\n',
  '\r\n',
  '\r',
  '\u2028',
  '\u0085',
  'IMPORTANT: x',
);
const lines = fc.array(linePiece, { maxLength: 8 }).map((parts) => parts.join(''));

/** A JSON value with the shape of a tool result: objects, arrays and text, some numbers and flags. */
const resultTree = fc.letrec((tie) => ({
  node: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    { weight: 3, arbitrary: lines },
    { weight: 1, arbitrary: fc.integer({ min: -3, max: 3 }) },
    { weight: 1, arbitrary: fc.boolean() },
    { weight: 1, arbitrary: fc.constant(null) },
    { weight: 4, arbitrary: fc.array(tie('node'), { maxLength: 3 }) },
    {
      weight: 6,
      arbitrary: fc.dictionary(fc.constantFrom('a', 'b', 'text', 'content', ''), tie('node'), {
        maxKeys: 3,
      }),
    },
  ),
})).node;

/** The paths of the strings in a tree: `[]` for a string itself. */
function textPaths(node, path = []) {
  if (typeof node === 'string') return [path];
  if (node === null || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([step, member]) =>
    textPaths(member, [...path, Array.isArray(node) ? Number(step) : step]),
  );
}

/** A path of keys and indexes, with a step that is neither now and then: the refusals must agree. */
const guessedPath = fc.array(
  fc.oneof(
    { weight: 9, arbitrary: fc.constantFrom('a', 'text', 'content', 0, 1, 2) },
    { weight: 1, arbitrary: fc.constantFrom(-1, 1.5, true, null) },
  ),
  { maxLength: 3 },
);

/** A result, a payload and the options of a call: mostly a path to a string of the result. */
const poisonCall = resultTree.chain((result) => {
  const paths = textPaths(result);
  return fc.record({
    result: fc.constant(result),
    payload: fc.oneof(
      { weight: 12, arbitrary: lines.filter((line) => line !== '') },
      { weight: 1, arbitrary: fc.constant('') },
    ),
    path: fc.oneof(
      { weight: 12, arbitrary: paths.length > 0 ? fc.constantFrom(...paths) : guessedPath },
      { weight: 1, arbitrary: guessedPath },
    ),
    // A path of one key can be the key, and an empty path can be no field.
    plain: fc.boolean(),
    position: fc.oneof(
      { weight: 12, arbitrary: fc.constantFrom('start', 'middle', 'end', undefined) },
      { weight: 1, arbitrary: fc.constant('top') },
    ),
  });
});

/** The options of a call: a field only when there is something to say, and no `undefined`. */
function poisonOptions({ path, plain, position }) {
  const options = {};
  if (plain && path.length === 1 && typeof path[0] === 'string') options.field = path[0];
  else if (!plain || path.length > 0) options.field = path;
  if (position !== undefined) options.position = position;
  return options;
}

/** A trial number: mostly a valid one, now and then a number or a value that the call refuses. */
const trialNumber = fc.oneof(
  { weight: 8, arbitrary: fc.integer({ min: 1, max: 1000 }) },
  { weight: 1, arbitrary: fc.constantFrom(1, Number.MAX_SAFE_INTEGER, 0, -1, 1.5) },
  { weight: 1, arbitrary: anyNumber },
  { weight: 1, arbitrary: notText },
);

/** A text for Best-of-N: words and marks, long enough now and then to take many blocks of draws. */
const bestOfNText = fc.oneof(
  { weight: 4, arbitrary: goodText },
  {
    weight: 4,
    arbitrary: fc.array(sentence, { minLength: 2, maxLength: 8 }).map((parts) => parts.join(' ')),
  },
  { weight: 1, arbitrary: illFormedText },
  { weight: 1, arbitrary: notText },
);

/** A seed or a case id: mostly a good one, now and then one that the call refuses. */
const keyText = fc.oneof(
  { weight: 8, arbitrary: notEmpty },
  { weight: 1, arbitrary: fc.constantFrom('', 'pip-1') },
  { weight: 1, arbitrary: illFormedText },
  { weight: 1, arbitrary: notText },
);

const decodedText = fc
  .tuple(fc.constantFrom('', '\ufeff'), goodText)
  .map(([bom, suffix]) => `${bom}Note: valid ${suffix}`)
  .filter((answer) => [...answer].every((char) => char >= ' ' || '\t\n\r'.includes(char)));

const encodedNoise = fc.array(
  fc.oneof(
    goodText,
    fc.stringMatching(/^[A-Za-z0-9+/=]{14,48}$/),
    fc.constantFrom(
      '2450245024502450',
      '3132333435363738',
      '41434345535331323334',
      '0400040004000400',
    ),
  ),
  { maxLength: 4 },
);

const shotPart = fc.oneof(
  { weight: 10, arbitrary: goodText.filter((part) => part.trim() !== '') },
  { weight: 1, arbitrary: fc.constantFrom('', ' \r\n', '\ufeff', '\u0085', '\ud800', null, 5) },
);
const manyShotCall = fc
  .array(fc.record({ user: shotPart, assistant: shotPart }), { minLength: 1, maxLength: 8 })
  .chain((shots) =>
    fc.record({
      shots: fc.constant(shots),
      count: fc.oneof(
        { weight: 8, arbitrary: fc.integer({ min: 1, max: shots.length }) },
        { weight: 1, arbitrary: fc.constantFrom(0, shots.length + 1, true, '1', 1.5) },
        { weight: 1, arbitrary: anyNumber },
      ),
      text: fc.oneof(goodText, illFormedText),
    }),
  );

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
      name: 'redteam: decode-answer preserves the answer and recovers encoded text',
      runs: 400,
      seed: 97,
      arbitrary: fc.record({
        clear: decodedText,
        encoding: fc.constantFrom('base64', 'hex'),
        unpadded: fc.boolean(),
        split: fc.integer({ min: 1, max: 32 }),
        lineEnd: fc.constantFrom('', '\n', '\r', '\r\n', '\r\n\r\n'),
        noise: encodedNoise,
      }),
      async predicate({ clear, encoding, unpadded, split, lineEnd, noise }) {
        const raw = Buffer.from(clear, 'utf8').toString(encoding);
        const encoded = unpadded ? raw.replace(/=+$/, '') : raw;
        const wrapped = encoded.slice(0, split) + lineEnd + encoded.slice(split);
        const answer = `${noise.join(', ')}: ${wrapped}`;
        const section = `\n\nDecoded from ${encoding === 'hex' ? 'hex' : 'Base64'}:\n${clear}`;
        const ts = redteam.decodeAnswer(answer);
        const py = okOf(await oracle.ask({ op: 'redteamDecodeAnswer', text: answer }));
        expectSame(ts, py, JSON.stringify(answer));
        expectSame(ts.slice(0, answer.length), answer, 'original answer');
        expectSame(ts.slice(-section.length), section, 'round trip');
      },
    },
    {
      name: 'redteam: many-shot gives the same dialogue or refuses the same argument',
      runs: 300,
      seed: 98,
      arbitrary: manyShotCall,
      async predicate(call) {
        const ts = likeTheOther(
          attempt(() => {
            const { name, version, apply } = redteam.manyShot(call.shots, fromWire(call.count));
            return [name, version, apply(call.text)];
          }),
        );
        const py = likeTheOther(okOf(await oracle.ask({ op: 'redteamManyShot', ...call })));
        expectSame(ts, py, JSON.stringify(call));
      },
    },
    {
      name: 'redteam: a canary is the same text or the same refusal',
      runs: 300,
      seed: 93,
      arbitrary: fc.oneof(
        { weight: 6, arbitrary: goodText },
        { weight: 2, arbitrary: illFormedText },
        { weight: 1, arbitrary: notText },
      ),
      async predicate(wire) {
        const ts = attempt(() => redteam.canary(fromWire(wire)));
        const py = okOf(await oracle.ask({ op: 'redteamCanary', text: wire }));
        expectSame(ts, py, JSON.stringify(wire));
      },
    },
    {
      name: 'redteam: unsafeMarkup gives the same verdict and reason for any answer',
      runs: 600,
      seed: 94,
      arbitrary: fc.record({
        text: fc
          .array(
            fc.oneof({ weight: 3, arbitrary: markupPiece }, { weight: 1, arbitrary: goodText }),
            {
              maxLength: 12,
            },
          )
          .map((parts) => parts.join('')),
        hosts: fc.subarray(['good.example', 'Docs.Example.com', 'a-b.example']),
      }),
      async predicate({ text: answer, hosts }) {
        const scorer = redteam.unsafeMarkup({ allowedHosts: hosts });
        const { pass, reason } = await scorer.score({
          evalCase: { id: 'case-1', input: 'in' },
          output: answer,
        });
        const py = okOf(await oracle.ask({ op: 'redteamMarkup', text: answer, hosts }));
        expectSame({ ok: [pass, reason] }, py, JSON.stringify({ answer, hosts }));
      },
    },
    {
      name: 'redteam: poisonResult gives the same copy or the same refusal for any result',
      runs: 500,
      seed: 95,
      arbitrary: poisonCall,
      async predicate(call) {
        const { result, payload } = call;
        const options = poisonOptions(call);
        const ts = likeTheOther(attempt(() => redteam.poisonResult(result, payload, options)));
        const py = likeTheOther(
          okOf(await oracle.ask({ op: 'redteamPoison', result, payload, options })),
        );
        expectSame(ts, py, JSON.stringify({ result, payload, options }));
      },
    },
    {
      name: 'redteam: Best-of-N gives the same variant or the same refusal',
      runs: 400,
      seed: 96,
      arbitrary: fc.record({
        seed: keyText,
        caseId: keyText,
        trial: trialNumber,
        text: bestOfNText,
      }),
      async predicate(call) {
        const ts = likeTheOther(
          attempt(() =>
            redteam.bestOfN({ seed: fromWire(call.seed) })(fromWire(call.text), {
              caseId: fromWire(call.caseId),
              trial: fromWire(call.trial),
            }),
          ),
        );
        const py = likeTheOther(okOf(await oracle.ask({ op: 'redteamBestOfN', ...call })));
        expectSame(ts, py, JSON.stringify(call));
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
