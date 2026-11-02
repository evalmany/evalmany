import { generateText, InvalidPromptError } from 'ai';
import { MockLanguageModelV3, MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { describeAiSdkModel, type MockFactory, messages, textResult } from './ai-sdk-suite.js';

// `ai` 7 has the mock for language model spec 4, and keeps the one for spec 3: an app on `ai` 7 can
// still use a provider package that implements spec 3.
const specV4: MockFactory = (generate) => {
  const model = new MockLanguageModelV4({
    modelId: 'mock-model',
    doGenerate: async (options) => generate(options),
  });
  return { model, calls: model.doGenerateCalls };
};

const specV3: MockFactory = (generate) => {
  const model = new MockLanguageModelV3({
    modelId: 'mock-model',
    doGenerate: async (options) => generate(options),
  });
  return { model, calls: model.doGenerateCalls };
};

describeAiSdkModel('aiSdkModel with ai 7 and a language model v4', specV4);
describeAiSdkModel('aiSdkModel with ai 7 and a language model v3', specV3);

describe('ai 7', () => {
  // The adapter sets `allowSystemInMessages` because of this difference with `ai` 6.
  it('rejects a system message in `messages` unless the call allows it', async () => {
    const model = new MockLanguageModelV4({ doGenerate: async () => textResult('ok') });

    // The error class is what the AI SDK documents. Its message text is not ours to pin.
    await expect(generateText({ model, messages })).rejects.toSatisfy((error) =>
      InvalidPromptError.isInstance(error),
    );
    await expect(
      generateText({ model, messages, allowSystemInMessages: true }),
    ).resolves.toMatchObject({ text: 'ok' });
  });
});
