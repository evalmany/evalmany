import { describe, expect, it } from 'vitest';
import { otelReporter } from '../src/index.js';

describe('otelReporter', () => {
  it('refuses a key that is not an option when it is created', () => {
    expect(() => otelReporter({ genAI: true } as never)).toThrow(
      new TypeError('otelReporter: "genAI" is not an option; did you mean "genAi"?'),
    );
  });
});
