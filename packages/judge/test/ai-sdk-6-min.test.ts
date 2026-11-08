import { MockLanguageModelV3 } from 'ai6-min/test';
import { vi } from 'vitest';
import { describeAiSdkModel, type MockFactory } from './ai-sdk-suite.js';

// Vitest hoists this factory before static imports; load the baseline inside the factory.
vi.mock('ai', async () => await import('ai6-min'));

const specV3: MockFactory = (generate) => {
  const model = new MockLanguageModelV3({
    modelId: 'mock-model',
    doGenerate: async (options) => generate(options),
  });
  return { model, calls: model.doGenerateCalls };
};

describeAiSdkModel('aiSdkModel with ai 6.0.214', specV3);
