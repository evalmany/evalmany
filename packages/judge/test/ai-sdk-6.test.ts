import { generateText } from 'ai';
import { MockLanguageModelV3 } from 'ai6/test';
import { describe, expect, it, vi } from 'vitest';
import { describeAiSdkModel, type MockFactory, messages, textResult } from './ai-sdk-suite.js';

// The package imports `ai`, and `ai` 7 is the one that is installed under that name. This test file
// loads `ai` 6 (installed as `ai6`) in its place, so the adapter and the suite run on `ai` 6.
// The factory loads it with `import()`: Vitest hoists `vi.mock` above the static imports, so the
// factory cannot use one.
vi.mock('ai', async () => await import('ai6'));

const specV3: MockFactory = (generate) => {
  const model = new MockLanguageModelV3({
    modelId: 'mock-model',
    doGenerate: async (options) => generate(options),
  });
  return { model, calls: model.doGenerateCalls };
};

describeAiSdkModel('aiSdkModel with ai 6 and a language model v3', specV3);

describe('ai 6', () => {
  // The adapter sets `allowSystemInMessages` because of this difference with `ai` 7. It also shows
  // that this file runs on `ai` 6: `ai` 7 throws here.
  it('only warns about a system message in `messages` unless the call allows it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const model = new MockLanguageModelV3({ doGenerate: async () => textResult('ok') });

    await generateText({ model, messages });
    // The warning text belongs to the AI SDK. The call that allows the message makes no warning.
    expect(warn).toHaveBeenCalled();

    warn.mockClear();
    await generateText({ model, messages, allowSystemInMessages: true });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
