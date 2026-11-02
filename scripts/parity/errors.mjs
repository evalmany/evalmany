// Property: a thrown value gets the same class in both languages (`error` for infrastructure,
// `fail` for anything else), for any shape that both can build. The shapes are those of
// spec/fixtures/error-classes.json: a name, a message, a status, a brand and a cause.
import fc from 'fast-check';
import { isInfrastructureError } from '../../packages/core/dist/esm/errors.js';
import { expectSame } from './check.mjs';
import { text } from './wire.mjs';

// Python builds the built-in class that has the name. These built-ins are infrastructure in Python
// only (the fixture marks such rows `only: python`), so the shapes leave them out.
const PYTHON_ONLY = new Set([
  'ConnectionError',
  'ConnectionResetError',
  'ConnectionRefusedError',
  'ConnectionAbortedError',
  'BrokenPipeError',
]);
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
  'TimeoutErrorX',
  'timeoutError',
  'Abort',
  '',
];

const statuses = fc.oneof(
  { weight: 4, arbitrary: fc.integer({ min: 350, max: 650 }) },
  { weight: 1, arbitrary: fc.integer({ min: -5, max: 1e6 }) },
  {
    weight: 1,
    arbitrary: fc.constantFrom(399, 400, 599, 600, 0, -400, 400.5, 503.25, '503', true, null, 1e21),
  },
);

const shape = fc
  .letrec((tie) => ({
    shape: fc.record(
      {
        name: fc.oneof(
          { weight: 4, arbitrary: fc.constantFrom(...NAMES) },
          { weight: 1, arbitrary: text.filter((t) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(t)) },
        ),
        message: fc.oneof(fc.constantFrom('', 'fetch failed', 'boom', '503'), text),
        status: statuses,
        statusCode: statuses,
        infrastructure: fc.constant(true),
        cause: fc.option(tie('shape'), { depthSize: 'small', maxDepth: 6, nil: undefined }),
      },
      { requiredKeys: ['name', 'message'] },
    ),
  }))
  .shape.filter(function allowed(candidate) {
    if (PYTHON_ONLY.has(candidate.name)) return false;
    if (candidate.name === 'TypeError' && candidate.message === 'fetch failed') return false;
    return candidate.cause === undefined || allowed(candidate.cause);
  });

/** The error of the shape, as a thrown value of JavaScript. */
function thrown({ name, message, status, statusCode, infrastructure, cause }) {
  const error = new Error(message, cause && { cause: thrown(cause) });
  return Object.assign(error, {
    name,
    ...(status !== undefined && { status }),
    ...(statusCode !== undefined && { statusCode }),
    ...(infrastructure && { trialkit: 'infrastructure' }),
  });
}

export function errorProperties(oracle) {
  return [false, true].map((floats) => ({
    name: `error class: the same for a value that is thrown${floats ? ' (Python floats)' : ''}`,
    runs: 1500,
    seed: floats ? 4 : 3,
    arbitrary: shape,
    async predicate(candidate) {
      const ts = { ok: isInfrastructureError(thrown(candidate)) ? 'error' : 'fail' };
      const py = await oracle.ask({ op: 'classify', shape: candidate, floats });
      expectSame(ts, py, `shape ${JSON.stringify(candidate)}`);
    },
  }));
}
