import { describe, expect, it } from 'vitest';
import { type AiSdkLanguageModel, type AiSdkModelOptions, aiSdkModel } from '../src/ai-sdk.js';

/** A language model as far as the id is concerned. No call reaches it. */
function languageModel(provider: string, modelId: string): AiSdkLanguageModel {
  return { specificationVersion: 'v3', provider, modelId };
}

describe('aiSdkModel id', () => {
  it.each([
    ['anthropic.messages', 'claude-haiku-5.5', 'anthropic:claude-haiku-5.5'],
    ['openrouter.chat', 'z-ai/glm-5.3-flash', 'openrouter:z-ai/glm-5.3-flash'],
    ['google.vertex.chat', 'gemini-3-flash', 'google:gemini-3-flash'],
    ['amazon-bedrock', 'anthropic.claude-haiku-5-5', 'amazon-bedrock:anthropic.claude-haiku-5-5'],
  ])('is derived from the provider %s and the model id %s: %s', (provider, modelId, id) => {
    expect(aiSdkModel({ model: languageModel(provider, modelId) }).id).toBe(id);
  });

  it('is gateway:<model> for a model that is a string, because the AI Gateway serves it', () => {
    expect(aiSdkModel({ model: 'anthropic/claude-haiku-5.5' }).id).toBe(
      'gateway:anthropic/claude-haiku-5.5',
    );
  });

  it('is the id of the options when they have one', () => {
    const model = languageModel('amazon-bedrock', 'anthropic.claude-haiku-5-5');

    expect(aiSdkModel({ model, id: 'bedrock:claude-haiku-5.5' }).id).toBe(
      'bedrock:claude-haiku-5.5',
    );
  });
});

describe('aiSdkModel options', () => {
  const model = languageModel('anthropic.messages', 'claude-haiku-5.5');

  it.each<[unknown, string]>([
    [
      { model: '' },
      'model must be a non-empty string or a language model that has a modelId, got ""',
    ],
    [{}, 'model must be a non-empty string or a language model that has a modelId, got undefined'],
    [
      { model: languageModel('anthropic.messages', '') },
      'model must be a non-empty string or a language model that has a modelId, got ""',
    ],
    [{ model, id: '' }, 'id must be a non-empty string, got ""'],
    [{ model, id: 7 }, 'id must be a non-empty string, got 7'],
  ])('rejects the options %j when it makes the model', (options, message) => {
    const make = () => aiSdkModel(options as AiSdkModelOptions);

    expect(make).toThrow(TypeError);
    expect(make).toThrow(`aiSdkModel: ${message}`);
  });
});
