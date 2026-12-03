import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as adapter from '../src/adapter.js';
import * as aiSdk from '../src/ai-sdk.js';
import * as core from '../src/index.js';
import { infrastructureError, isInfrastructureError } from '../src/index.js';
import * as internal from '../src/internal.js';
import { nestsTooDeep } from '../src/json.js';
import * as otel from '../src/otel.js';
import { VERSION } from '../src/version.js';

describe('package', () => {
  it('records the version from package.json', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(VERSION).toBe(pkg.version);
  });

  it.each(['startRun', 'VERSION'])('does not expose %s from the root', (name) => {
    expect(Object.hasOwn(core, name)).toBe(false);
  });

  it('exports run plumbing for adapter authors', () => {
    expect(typeof adapter.startRun).toBe('function');
  });

  it('keeps the two converters under distinct names', () => {
    expect(typeof aiSdk.spansOfAiSdk).toBe('function');
    expect(Object.hasOwn(aiSdk, 'spansOf')).toBe(false);
    expect(typeof otel.spansOf).toBe('function');
  });

  it('shares the JSON text depth scanner only through the internal subpath', () => {
    expect(internal.nestsTooDeep).toBe(nestsTooDeep);
    expect(Object.hasOwn(core, 'nestsTooDeep')).toBe(false);
  });

  it('shares the plain JSON container classifier only through the internal subpath', () => {
    expect(typeof internal.plainJsonContainerKind).toBe('function');
    expect(Object.hasOwn(core, 'plainJsonContainerKind')).toBe(false);
    expect(internal.plainJsonContainerKind(Object.setPrototypeOf([], null))).toBe('array');
    expect(internal.plainJsonContainerKind(Object.create(null))).toBe('object');
    expect(internal.plainJsonContainerKind(Object.setPrototypeOf([], []))).toBeUndefined();
  });
});

describe('infrastructure errors', () => {
  it('are recognized after a JSON round trip, as when they cross a worker boundary', () => {
    const error = infrastructureError('judge returned 503', { cause: 'upstream' });
    expect(isInfrastructureError(error)).toBe(true);
    const serialized = JSON.parse(JSON.stringify({ ...error, message: error.message }));
    expect(isInfrastructureError(serialized)).toBe(true);
    expect(isInfrastructureError(new Error('judge returned 503'))).toBe(false);
  });
});
