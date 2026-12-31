import { misuse } from './brands.js';
import { toErrorInfo } from './errors.js';
import type { TrialEnd } from './trial-types.js';

/** A runner adapter turns off the runner's timeout, leaving only the trial deadline. */
const FAKE_TIMERS =
  'fake timers do not work in an eval test: they stop the time limit of each trial (trialTimeoutMs), the only limit of the test; use real timers in the file of the eval (vi.useRealTimers(), jest.useRealTimers())';

/** The run keeps its clock and reporter timers even when a later case restores real timers. */
export function checkSuiteTimers(inSuite: boolean | undefined): void {
  if (inSuite && fakeTimers()) throw new TypeError(FAKE_TIMERS);
}

/** After startup a refusal ends the case in `error`, with the suite declaration as its frame. */
export function refusedForFakeTimers(trial: number): TrialEnd | undefined {
  if (!fakeTimers()) return undefined;
  const error = toErrorInfo(misuse(new TypeError(FAKE_TIMERS), ''));
  return {
    refused: true,
    result: {
      trial,
      outcome: 'error',
      errorClass: 'misuse',
      scores: [],
      durationMs: 0,
      error,
      attachments: [],
    },
  };
}

// A Jest spy does not expose the clock of its wrapped function. Other methods installed by the same
// fake clock expose it, including the list of methods that clock replaced.
const CLOCK_SOURCES = [
  'clearTimeout',
  'setInterval',
  'clearInterval',
  'setImmediate',
  'clearImmediate',
  'Date',
  'performance',
] as const;

/**
 * Detects clock-marked fake timers, also through a Jest call-through spy when another method exposes
 * that clock. A mock marker alone is not enough: the spy may wrap a real timer. Legacy timers and a
 * fake timer whose clock is hidden on every installed method cannot be reliably detected. Never throws.
 */
function fakeTimers(): boolean {
  try {
    const timer = globalThis.setTimeout;
    if (hasClock(timer) || hasClock(globalThis.performance)) return true;
    if (!('_isMockFunction' in timer) || timer._isMockFunction !== true) return false;
    const getImplementation =
      'getMockImplementation' in timer ? timer.getMockImplementation : undefined;
    const implementation =
      typeof getImplementation === 'function' ? getImplementation.call(timer) : undefined;
    return anotherClockFakesTimeout(implementation);
  } catch {
    return false;
  }
}

function hasClock(value: object): boolean {
  const clock = 'clock' in value ? value.clock : undefined;
  return typeof clock === 'object' && clock !== null;
}

function anotherClockFakesTimeout(implementation: unknown): boolean {
  // Timer globals are runtime-dependent (for example, browsers need not have setImmediate).
  const globals = globalThis as unknown as Record<string, unknown>;
  for (const name of CLOCK_SOURCES) {
    if (clockFakesTimeout(globals[name], implementation)) return true;
  }
  return false;
}

function clockFakesTimeout(source: unknown, implementation: unknown): boolean {
  if ((typeof source !== 'object' || source === null) && typeof source !== 'function') return false;
  if (!('clock' in source)) return false;
  const otherClock = source.clock;
  if (typeof otherClock !== 'object' || otherClock === null || !('methods' in otherClock))
    return false;
  const original = '_setTimeout' in otherClock ? otherClock._setTimeout : undefined;
  return (
    Array.isArray(otherClock.methods) &&
    otherClock.methods.includes('setTimeout') &&
    implementation !== original
  );
}
