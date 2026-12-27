// Property: a thrown value gets the same class in both languages (`error` for infrastructure,
// `fail` for anything else), for any shape that both can build. A shape has the fields of
// spec/fixtures/error-classes.json that both languages have: a name, a message, a constructor name,
// a status, a `response`, a `reason`, an operating-system code, the brand, and the errors that it
// links (`cause`, `lastError` and `errors`, to the depth of three links and the bound of 64
// values). A shape that one language cannot build (a thrown JSON value, an exception group, a
// network code that only Node.js has) stays with the rows of that fixture that are marked `only`.
import fc from 'fast-check';
import { isInfrastructureError } from '../../packages/core/dist/esm/errors.js';
import { expectSame } from './check.mjs';
import { text } from './wire.mjs';

const NAMES = [
  'Error',
  'TypeError',
  'TimeoutError',
  'AbortError',
  'APIError',
  'InfrastructureError',
  'RateLimitError',
  'KeyError',
  'ValueError',
  'SyntaxError',
  'AssertionError',
  'RuntimeError',
  'OSError',
  'CancelledError',
  'HTTPError',
  'Exception',
  'BaseException',
  'StopIteration',
  'ReadTimeout',
  'ConnectError',
  'RetryError',
  'AI_RetryError',
  'TimeoutErrorX',
  'timeoutError',
  'Abort',
  '',
];
// The codes that both languages know as a failed network (TypeScript reads `code`, and Python the
// `errno` of an `OSError`), and codes that neither does.
const NETWORK_CODES = [
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
];
const OTHER_CODES = ['ENOENT', 'EACCES', 'EEXIST'];

const statuses = fc.oneof(
  { weight: 2, arbitrary: fc.integer({ min: 350, max: 650 }) },
  { weight: 1, arbitrary: fc.integer({ min: -5, max: 1e6 }) },
  {
    weight: 2,
    arbitrary: fc.constantFrom(399, 400, 599, 600, 0, -400, 400.5, 503.25, '503', true, null, 1e21),
  },
);
const name = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom(...NAMES) },
  { weight: 1, arbitrary: text.filter((t) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(t)) },
);

/** `arbitrary`, or `undefined` `absent` times in `absent + 1`: a field that few shapes have. */
const sometimes = (arbitrary, absent = 3) =>
  fc.oneof({ weight: absent, arbitrary: fc.constant(undefined) }, { weight: 1, arbitrary });

/** The record without the fields that the generator left `undefined`. */
const present = (record) =>
  Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));

/** The fields of a shape that no link holds. */
const fields = {
  name,
  message: fc.oneof(fc.constantFrom('', 'fetch failed', 'boom', '503'), text),
  constructorName: sometimes(fc.constantFrom(...NAMES.filter((candidate) => candidate !== ''))),
  status: sometimes(statuses),
  statusCode: sometimes(statuses),
  response: sometimes(fc.record({ status: statuses, statusCode: statuses }, { requiredKeys: [] })),
  reason: sometimes(fc.constantFrom('maxRetriesExceeded', 'errorNotRetryable', 'abort', '')),
  code: sometimes(fc.constantFrom(...NETWORK_CODES, ...OTHER_CODES)),
  infrastructure: sometimes(fc.constant(true), 9),
};

const shape = fc.letrec((tie) => ({
  shape: fc.oneof(
    { depthSize: 'small', maxDepth: 5, depthIdentifier: 'links' },
    tie('plain'),
    tie('linked'),
  ),
  plain: fc.record(fields).map(present),
  linked: fc
    .record({
      ...fields,
      cause: sometimes(tie('shape'), 1),
      lastError: sometimes(tie('shape'), 1),
      errors: sometimes(fc.array(tie('shape'), { maxLength: 3 }), 1),
    })
    .map(present),
})).shape;

// A list of 58 to 70 errors, with one outage at a place that is inside the bound of 64 values
// or outside it, and no more than two links before the list.
const wide = fc
  .record({
    size: fc.integer({ min: 58, max: 70 }),
    at: fc.integer({ min: 56, max: 69 }),
    cause: fc.boolean(),
    lastError: fc.boolean(),
  })
  .map((chosen) => {
    const quiet = { name: 'Error', message: 'quiet' };
    const errors = Array.from({ length: chosen.size }, (_, index) =>
      index === chosen.at ? { name: 'TimeoutError', message: 'slow' } : quiet,
    );
    return {
      name: 'Error',
      message: 'wide',
      errors,
      ...(chosen.cause && { cause: quiet }),
      ...(chosen.lastError && { lastError: quiet }),
    };
  });

const links = ({ cause, lastError, errors = [] }) =>
  [cause, lastError, ...errors].filter((link) => link !== undefined);

/**
 * A shape that both languages build in the same way. The Node.js `TypeError: fetch failed` is
 * about infrastructure in TypeScript only. Python builds a `code` as an `OSError`, which has no
 * constructor name of its own to give.
 */
function buildable(candidate) {
  if (candidate.name === 'TypeError' && candidate.message === 'fetch failed') return false;
  if (candidate.code !== undefined && candidate.constructorName !== undefined) return false;
  return links(candidate).every(buildable);
}

/** The error of the shape, as a thrown value of JavaScript. */
function thrown(chosen) {
  const { constructorName, cause, lastError, errors, infrastructure, ...rest } = chosen;
  const ErrorClass =
    constructorName === undefined
      ? Error
      : Object.defineProperty(class extends Error {}, 'name', { value: constructorName });
  const error = new ErrorClass(rest.message, cause && { cause: thrown(cause) });
  return Object.assign(error, {
    ...rest,
    ...(lastError !== undefined && { lastError: thrown(lastError) }),
    ...(errors !== undefined && { errors: errors.map(thrown) }),
    ...(infrastructure && { evalmany: 'infrastructure' }),
  });
}

// How many of 1500 generated shapes must be of each class, and must have each field somewhere.
const MIN_OF_A_CLASS = 400;
const MIN_SHAPES_WITH_FIELD = 100;

const shapes = fc
  .oneof({ weight: 9, arbitrary: shape }, { weight: 1, arbitrary: wide })
  .filter(buildable);

/** The names of the fields that a shape and the shapes that it links have. */
const fieldsOf = (candidate) => [...Object.keys(candidate), ...links(candidate).flatMap(fieldsOf)];

export function errorProperties(oracle) {
  const sameClass = (floats) => ({
    name: `error class: the same for a value that is thrown${floats ? ' (Python floats)' : ''}`,
    runs: 1500,
    seed: floats ? 4 : 3,
    arbitrary: shapes,
    async predicate(candidate) {
      const ts = { ok: isInfrastructureError(thrown(candidate)) ? 'error' : 'fail' };
      const py = await oracle.ask({ op: 'classify', shape: candidate, floats });
      expectSame(ts, py, `shape ${JSON.stringify(candidate)}`);
    },
  });
  return [
    sameClass(false),
    sameClass(true),
    {
      // The shapes must reach both classes and every field, or the properties above would agree
      // on a rule that they never test.
      name: 'error class: the generated shapes reach both classes and every field',
      runs: 1,
      seed: 3,
      arbitrary: fc.constant(null),
      predicate() {
        const sample = fc.sample(shapes, { numRuns: 1500, seed: 3 });
        const classes = { error: 0, fail: 0 };
        for (const candidate of sample) {
          classes[isInfrastructureError(thrown(candidate)) ? 'error' : 'fail'] += 1;
        }
        const withField = new Map();
        for (const candidate of sample) {
          for (const field of new Set(fieldsOf(candidate))) {
            withField.set(field, (withField.get(field) ?? 0) + 1);
          }
        }
        const names = [...Object.keys(fields), 'cause', 'lastError', 'errors'];
        const rare = names.filter((field) => (withField.get(field) ?? 0) < MIN_SHAPES_WITH_FIELD);
        if (classes.error < MIN_OF_A_CLASS || classes.fail < MIN_OF_A_CLASS || rare.length > 0) {
          const counts = names.map((field) => `${field} ${withField.get(field) ?? 0}`).join(', ');
          throw new Error(
            `of 1500 shapes, ${classes.error} are errors and ${classes.fail} are failures; shapes with a field: ${counts}`,
          );
        }
      },
    },
  ];
}
