import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { infrastructureError, isInfrastructureError, VERSION } from '../src/index.js';

describe('package', () => {
  it('records the version from package.json', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(VERSION).toBe(pkg.version);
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
