import { MockLanguageModelV3, MockLanguageModelV4 } from 'ai7-min/test';
import { vi } from 'vitest';
import { describeAiSdkModel, type MockFactory } from './ai-sdk-suite.js';

// Vitest hoists this factory before static imports; load the baseline inside the factory.
vi.mock('ai', async () => await import('ai7-min'));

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

describeAiSdkModel('aiSdkModel with ai 7.0.0 and language model v4', specV4);
describeAiSdkModel('aiSdkModel with ai 7.0.0 and language model v3', specV3);
