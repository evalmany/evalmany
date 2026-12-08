// Generated rows for the scorers that compare text, lists, JSON, loops and numbers. Words and
// separators come from small pools, so that two texts overlap often and the scores fall between 0
// and 1. A row has the shape of `scorerAnswer` in `scorers.mjs`.
import fc from 'fast-check';

const WORDS =
  "the a an cat cats running ran happiness Hello WORLD it's e-mail foo_bar x1 caresses ponies agreed plastered motoring sing conflated troubled sized hopping falling hissing fizzed failing filing happy sky relational conditional rational valenci digitizer conformabli radicalli differentli vileli analogousli vietnamization predication operator feudalism decisiveness hopefulness callousness formaliti sensitiviti triplicate formative formalize electriciti electrical hopeful goodness revival allowance inference airliner adjustable defensible irritant replacement adjustment dependent adoption homologou communism activate angulariti homologous effective bowdlerize probate rate cease controll roll é naïve 😀 日本語 ǅ ΣΑΣ İ ß".split(
    ' ',
  );
const SEPARATORS = [
  ' ',
  ' ',
  ' ',
  '  ',
  '\t',
  '\n',
  ', ',
  '. ',
  '-',
  '\u00a0',
  '\ufeff',
  '\u0085',
  '\u2028',
  '\u001f',
  '!',
  "'",
  '"',
  '(',
  ')',
];

/** Text of up to `maxWords` words, each followed by a separator of `separators`. */
const phrase = (maxWords, separators = SEPARATORS) =>
  fc
    .array(fc.tuple(fc.constantFrom(...WORDS), fc.constantFrom(...separators)), {
      maxLength: maxWords,
    })
    .map((parts) => parts.map((part) => part.join('')).join(''));

// Lists and JSON refuse a lone surrogate, so only rows of the text scorers (`rouge`, `bleu`,
// `membership`) get separators that hold one.
const LONE_SURROGATE_SEPARATORS = [...SEPARATORS, '\ud800'];

// How to turn one text into a near copy: drop words, reverse the rest, add a tail whose separators
// come from `separators`.
const editsWith = (separators) =>
  fc.record({
    drop: fc.array(fc.constantFrom(false, false, false, false, true), {
      minLength: 1,
      maxLength: 8,
    }),
    reverse: fc.constantFrom(false, false, true),
    tail: fc.oneof({ weight: 2, arbitrary: fc.constant('') }, phrase(2, separators)),
  });
const edits = editsWith(LONE_SURROGATE_SEPARATORS);
const listEdits = editsWith(SEPARATORS);

function nearCopy(text, { drop, reverse, tail }) {
  const words = text.split(' ').filter((_, index) => !drop[index % drop.length]);
  if (reverse) words.reverse();
  return words.join(' ') + tail;
}

const threshold = fc.constantFrom(0, 1, 0.5, 0.8, 0.3, 0.999999, 1e-7, 0.9999999999999999);

/** A text, and a text that is the same, a near copy of it, its upper case, or another text. */
const textPair = fc
  .tuple(
    phrase(8, LONE_SURROGATE_SEPARATORS),
    edits,
    phrase(2, LONE_SURROGATE_SEPARATORS),
    fc.constantFrom('same', 'near', 'near', 'upper', 'other'),
  )
  .map(([expected, change, other, kind]) => {
    const near = nearCopy(expected, change);
    return {
      expected,
      near,
      output: { same: expected, near, upper: expected.toUpperCase(), other }[kind],
    };
  });

// The references of `bleu` and `membership`: one text, or up to three near copies of it.
const references = fc.oneof(
  fc.constant(undefined),
  fc.array(edits, { minLength: 1, maxLength: 3 }),
);
const expectedOf = ({ expected }, copies) =>
  copies === undefined ? expected : copies.map((change) => nearCopy(expected, change));

/** Rows of `rouge`, `bleu` and `membership`. */
export const lexicalRows = fc.oneof(
  fc
    .tuple(
      textPair,
      fc.record({
        variant: fc.constantFrom('rouge1', 'rouge2', 'rougeL'),
        stem: fc.boolean(),
        threshold,
      }),
    )
    .map(([{ output, expected }, options]) => ({ scorer: 'rouge', output, expected, options })),
  fc
    .tuple(
      textPair,
      references,
      fc.record(
        {
          threshold,
          weights: fc.constantFrom(
            [1],
            [0.5, 0.5],
            [0.25, 0.25, 0.25, 0.25],
            [0.1, 0.2, 0.3, 0.4],
            [0.5, 0.5, 0],
            [1 / 3, 1 / 3, 1 / 3],
          ),
        },
        { requiredKeys: ['threshold'] },
      ),
    )
    .map(([pair, copies, options]) => ({
      scorer: 'bleu',
      output: pair.near,
      expected: expectedOf(pair, copies),
      options,
    })),
  fc.tuple(textPair, references).map(([pair, copies]) => ({
    scorer: 'membership',
    output: pair.output,
    expected: expectedOf(pair, copies),
    options: {},
  })),
);

// --- lists and JSON ------------------------------------------------------------------------

// The output of a list match keeps, changes, replaces or adds items of the expected list.
const itemChoices = fc.array(
  fc.record({
    pick: fc.nat(),
    kind: fc.constantFrom('same', 'near', 'other'),
    change: listEdits,
    other: phrase(2),
  }),
  { maxLength: 7 },
);

const listMatchRows = fc
  .tuple(
    fc.array(phrase(3), { maxLength: 5 }),
    itemChoices,
    fc.record({ threshold, allowExtra: fc.boolean() }),
  )
  .map(([expected, choices, options]) => ({
    scorer: 'listMatch',
    expected,
    output: choices.map(({ pick, kind, change, other }) => {
      if (expected.length === 0 || kind === 'other') return other;
      const item = expected[pick % expected.length];
      return kind === 'same' ? item : nearCopy(item, change);
    }),
    options,
  }));

const JSON_KEYS = [
  'a',
  'b',
  'c',
  'é',
  '😀',
  '\ud7ff',
  '\ue000',
  '\u{10000}',
  'k1',
  'k10',
  'k2',
  '',
];
const jsonLeaf = fc.oneof(
  fc.constantFrom(null, true, false, 0, 1, -1, 2.5, 1e21, 1e-7, 0.1, 0.3, 7, 1e300, 5e-324),
  fc.integer({ min: -1000, max: 1000 }),
  fc.double({ min: 0, max: 100, noNaN: true }),
  fc.constantFrom('', 'a', 'ab'),
  phrase(2),
);
const jsonValue = fc.letrec((tie) => ({
  value: fc.oneof(
    { depthSize: 'small', maxDepth: 3 },
    { weight: 4, arbitrary: jsonLeaf },
    { weight: 1, arbitrary: tie('array') },
    { weight: 1, arbitrary: tie('object') },
  ),
  array: fc.array(tie('value'), { maxLength: 4 }),
  object: fc
    .array(fc.tuple(fc.constantFrom(...JSON_KEYS), tie('value')), { maxLength: 4 })
    .map((entries) => Object.fromEntries(entries)),
})).value;

// A near copy of a JSON value takes many small choices. A seed gives them, from this stream.
function stream(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

const FACTORS = [1, 1, 2, -1, 1.0001, 0.5];
const SUFFIXES = ['x', '', ' '];

/** Drops, replaces and changes parts of `value`; `replacement()` makes a new part. */
function nearJson(value, next, replacement) {
  if (next() < 0.35) return replacement();
  if (Array.isArray(value)) {
    const kept = value.filter(() => next() > 0.1).map((item) => nearJson(item, next, replacement));
    return next() < 0.2 ? [...kept, replacement()] : kept;
  }
  if (value !== null && typeof value === 'object') {
    const kept = Object.entries(value)
      .filter(() => next() > 0.1)
      .map(([name, item]) => [name, nearJson(item, next, replacement)]);
    if (next() < 0.2) kept.push([JSON_KEYS[Math.floor(next() * 3)], replacement()]);
    return Object.fromEntries(kept);
  }
  if (typeof value === 'number' && next() < 0.5) return value * FACTORS[Math.floor(next() * 6)];
  if (typeof value === 'string' && next() < 0.5) return value + SUFFIXES[Math.floor(next() * 3)];
  return value;
}

const jsonSimilarityRows = fc
  .tuple(
    jsonValue,
    jsonValue,
    fc.integer(),
    fc.constantFrom(true, true, true, true, false),
    fc.record({ threshold }),
  )
  .map(([expected, other, seed, near, options]) => ({
    scorer: 'jsonSimilarity',
    expected,
    output: near ? nearJson(expected, stream(seed), () => other) : other,
    options,
  }));

/** Rows of `listMatch` and `jsonSimilarity`. */
export const structureRows = fc.oneof(listMatchRows, jsonSimilarityRows);

// --- loops ---------------------------------------------------------------------------------

const TEXTS = [
  'same',
  'same',
  'Same  text.',
  'SAME text',
  'diff',
  '',
  'é',
  'a\u00a0b',
  'same\ufeff',
  'ǅ',
  'ΣΑΣ',
];
const messagesOf = (shape, text) =>
  ({
    text: [{ role: 'assistant', parts: [{ type: 'text', content: text }] }],
    legacy: [{ role: 'assistant', content: text, parts: [] }],
    toolCall: [{ role: 'assistant', parts: [{ type: 'tool_call', name: 'x' }] }],
    twoMessages: [
      {
        role: 'assistant',
        parts: [
          { type: 'text', content: text },
          { type: 'text', content: 'x' },
        ],
      },
      { role: 'assistant', parts: [{ type: 'text', content: text }] },
    ],
    none: undefined,
  })[shape];

const spanChoice = fc.record({
  operation: fc.constantFrom('chat', 'chat', 'generate_content', 'execute_tool', 'other'),
  name: fc.constantFrom('agent', 'plan', 'step', 'chat'),
  text: fc.constantFrom(...TEXTS),
  shape: fc.constantFrom('text', 'text', 'text', 'legacy', 'toolCall', 'twoMessages', 'none'),
  parent: fc.option(fc.nat(), { nil: undefined, freq: 5 }),
});

/** Rows of `loopCheck`: model calls that repeat their text, and spans that nest under one name. */
export const loopCheckRows = fc.record({
  scorer: fc.constant('loopCheck'),
  output: fc.constant('x'),
  options: fc.record(
    { maxStagnant: fc.integer({ min: 1, max: 3 }), maxRecursion: fc.integer({ min: 1, max: 3 }) },
    { requiredKeys: [] },
  ),
  spans: fc.array(spanChoice, { minLength: 1, maxLength: 8 }).map((choices) =>
    choices.map(({ operation, name, text, shape, parent }, index) => {
      const model = operation === 'chat' || operation === 'generate_content';
      const messages = model ? messagesOf(shape, text) : undefined;
      return {
        name: operation === 'execute_tool' ? 'tool' : name,
        spanId: `s${index}`,
        ...(parent !== undefined && index > 0 && { parentSpanId: `s${parent % index}` }),
        attributes: {
          'gen_ai.operation.name': operation,
          ...(messages && { 'gen_ai.output.messages': messages }),
          ...(operation === 'execute_tool' && { 'gen_ai.tool.name': 'tool' }),
        },
        status: 'ok',
      };
    }),
  ),
});

// --- numbers -------------------------------------------------------------------------------

const NUMBERS = [
  0, 1, -1, 2.5, 1e21, 1e-7, 0.1, 0.3, 1e300, -1e300, 1.7976931348623157e308, 5e-324, 100, 99.5, 3,
];

/** Rows of `numeric` with the options that set its score: `tolerance`, `relativeTolerance`, `scale`. */
export const numericRows = fc.record({
  scorer: fc.constant('numeric'),
  output: fc.constantFrom(...NUMBERS),
  expected: fc.constantFrom(...NUMBERS),
  options: fc.oneof(
    {
      weight: 9,
      arbitrary: fc.record(
        {
          tolerance: fc.constantFrom(0, 0.1, 1, 1e-9),
          relativeTolerance: fc.constantFrom(0, 0.01, 0.5, 1),
          scale: fc.constantFrom(1, 10, 1e-9, 1e300, 'relative'),
        },
        { requiredKeys: [] },
      ),
    },
    // Each one is refused, with the same message in both languages.
    fc.constantFrom({ tolerance: -1 }, { relativeTolerance: -1 }, { scale: 0 }, { scale: -1 }),
  ),
});
