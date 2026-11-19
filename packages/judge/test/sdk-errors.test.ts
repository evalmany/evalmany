import {
  APIUserAbortError as AnthropicAbort,
  APIConnectionError as AnthropicConnection,
  APIConnectionTimeoutError as AnthropicTimeout,
} from '@anthropic-ai/sdk';
import { isInfrastructureError } from '@trialkit/core';
import { APICallError, generateText, RetryError as RetryError7 } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { RetryError as RetryError6 } from 'ai6';
import {
  APIUserAbortError as Anthropic0Abort,
  APIConnectionError as Anthropic0Connection,
  APIConnectionTimeoutError as Anthropic0Timeout,
} from 'anthropic0-min';
import {
  APIUserAbortError as OpenAI7Abort,
  APIConnectionError as OpenAI7Connection,
  APIConnectionTimeoutError as OpenAI7Timeout,
} from 'openai';
import {
  APIUserAbortError as OpenAI6Abort,
  APIConnectionError as OpenAI6Connection,
  APIConnectionTimeoutError as OpenAI6Timeout,
} from 'openai6';
import { describe, expect, it, vi } from 'vitest';

describe('infrastructure errors from the real SDK classes', () => {
  it.each([
    ['openai 6', new OpenAI6Timeout()],
    ['openai 7', new OpenAI7Timeout()],
  ])('classifies the bare %s connection timeout', (_sdk, error) => {
    expect(error.name).toBe('Error');
    expect(isInfrastructureError(error)).toBe(true);
  });

  it.each([
    ['openai 6 connection', new OpenAI6Connection({})],
    ['openai 7 connection', new OpenAI7Connection({})],
    ['openai 6 abort', new OpenAI6Abort()],
    ['openai 7 abort', new OpenAI7Abort()],
    ['anthropic 1 connection', new AnthropicConnection({})],
    ['anthropic 1 timeout', new AnthropicTimeout()],
    ['anthropic 1 abort', new AnthropicAbort()],
    ['anthropic 0 connection', new Anthropic0Connection({})],
    ['anthropic 0 timeout', new Anthropic0Timeout()],
    ['anthropic 0 abort', new Anthropic0Abort()],
  ])('classifies a bare %s error', (_sdk, error) => {
    expect(isInfrastructureError(error)).toBe(true);
  });

  it.each([
    ['ai 6', RetryError6],
    ['ai 7', RetryError7],
  ])('classifies an exhausted %s retry error', (_sdk, RetryError) => {
    const error = new RetryError({
      message: 'retries exhausted',
      reason: 'maxRetriesExceeded',
      errors: [new Error('request failed')],
    });
    expect(isInfrastructureError(error)).toBe(true);
  });

  it('classifies the error the AI SDK throws after it exhausts retries', async () => {
    vi.useFakeTimers();
    try {
      const failure = new APICallError({
        message: 'provider unavailable',
        url: 'https://example.invalid',
        requestBodyValues: {},
        statusCode: 503,
        isRetryable: true,
      });
      const model = new MockLanguageModelV4({
        doGenerate: async () => {
          throw failure;
        },
      });
      const result = generateText({ model, prompt: 'test', maxRetries: 1 }).catch(
        (caught: unknown) => caught,
      );
      await vi.runAllTimersAsync();
      const error = await result;
      expect(model.doGenerateCalls).toHaveLength(2);
      expect(RetryError7.isInstance(error)).toBe(true);
      expect(error).toMatchObject({ reason: 'maxRetriesExceeded', lastError: failure });
      expect(isInfrastructureError(error)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
