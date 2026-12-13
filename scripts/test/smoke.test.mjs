import { describe, expect, it } from 'vitest';
import { createSuiteScopes } from '../../packages/core/src/adapter.js';
import {
  expandsCases,
  exportsOtel,
  findsCanaries,
  generatesCases,
  importsOtel,
  loadsMlflow,
  readsFiles,
  replaysCalls,
  runsAdditionalEntries,
  runsAiSdk,
  runsModelAdapter,
  runsScorersAndJudges,
  runsSuite,
  runsTypesafe,
  timesOutHungTask,
  usesUtil,
  writesJsonLines,
} from '../smoke.mjs';

// `pnpm smoke` runs each check on the built packages. Here each check gets a package that is
// broken, and must say so: a check that no longer notices a broken build would pass in silence.

const LABEL = 'node import';
/** An object whose every member is a function that returns an empty object. */
const anything = () => new Proxy({}, { get: () => () => ({}) });
const rate = () => ({ atLeast: () => ({}) });

describe('the checks of the smoke test', () => {
  it('see a util function that gives another result', async () => {
    const util = {
      canonicalJson: () => '{}',
      sha256Hex: async () => '',
      describeValue: () => '',
      isPlainObject: () => false,
    };

    await expect(usesUtil(util, LABEL)).rejects.toThrow(/^node import: util gave "\{\}", not /);
  });

  it('see converted spans that are not the spans of the fixture', () => {
    expect(() => importsOtel({ spansOf: () => [] }, LABEL)).toThrow(
      'node import: @trialkit/core/otel imported []',
    );
  });

  it('see a suite with other tests, and a test that does not pass', async () => {
    const test = (name, status) => ({ name, run: async () => ({ status }) });
    const suite = (tests) => ({
      createSuite: () => ({ name: 'suite', testsFor: () => tests, close: async () => {} }),
      createSuiteScopes,
      rate,
    });

    await expect(runsSuite(suite([test('one', 'pass')]), LABEL)).rejects.toThrow(
      'node import: createSuite made the tests one for suite',
    );
    const failing = [test('one', 'pass'), test('set checks', 'fail')];
    await expect(runsSuite(suite(failing), LABEL)).rejects.toThrow(
      /^node import: the test set checks reported \{"status":"fail"\}/,
    );
  });

  it('see a hung task that does not end in error with a TimeoutError', async () => {
    const answers = (outcome) => ({ runEval: async () => ({ cases: [{ outcome }] }) });

    await expect(timesOutHungTask(answers('pass'), LABEL)).rejects.toThrow(
      'node import: the hung task ended with {"outcome":"pass"}',
    );
    const other = { runEval: async () => ({ cases: [{ outcome: 'error', reason: 'Error: x' }] }) };
    await expect(timesOutHungTask(other, LABEL)).rejects.toThrow(/the hung task ended with/);
  });

  it('see an eval of the scorers and the judges that does not pass', async () => {
    const failing = {
      runEval: async () => ({ summary: { ok: false }, cases: [{ outcome: 'fail' }] }),
    };

    await expect(
      runsScorersAndJudges(failing, { scorers: anything(), judge: anything() }, LABEL),
    ).rejects.toThrow('node import: strings ended with {"ok":false}');
  });

  it('see a model adapter that gives another id or reply', async () => {
    const openai = { openaiModel: () => ({ id: 'wrong', generate: async () => ({ text: 'x' }) }) };

    await expect(runsModelAdapter({ openai }, LABEL)).rejects.toThrow(
      /^node import: openaiModel gave /,
    );
  });

  it('rejects broken testing, AI SDK span and Anthropic entries', async () => {
    const testing = {
      trialContext: () => {
        const metrics = {};
        return {
          metrics,
          metric: (name, value) => {
            metrics[name] = value;
          },
        };
      },
    };
    const coreAiSdk = { spansOfAiSdk: async () => [{}, { name: 'execute_tool lookup' }] };
    const anthropic = { anthropicModel: () => ({ id: 'wrong', generate: async () => ({}) }) };
    const brokenTesting = { trialContext: () => ({ metric: () => {}, metrics: {} }) };
    await expect(
      runsAdditionalEntries({ testing: brokenTesting, coreAiSdk, anthropic }, LABEL),
    ).rejects.toThrow('trialContext');
    await expect(
      runsAdditionalEntries(
        { testing, coreAiSdk: { spansOfAiSdk: async () => [] }, anthropic },
        LABEL,
      ),
    ).rejects.toThrow('spansOfAiSdk');
    await expect(runsAdditionalEntries({ testing, coreAiSdk, anthropic }, LABEL)).rejects.toThrow(
      'anthropicModel',
    );
  });

  it('rejects an AI SDK adapter that does not call its provider or preserve the reply', async () => {
    const aiTesting = { MockLanguageModelV3: class {} };
    const aiSdk = {
      aiSdkModel: () => ({ id: 'wrong', generate: async () => ({ json: {}, usage: {} }) }),
    };
    await expect(runsAiSdk({ aiSdk, aiTesting }, LABEL)).rejects.toThrow(
      /^node import: aiSdkModel gave /,
    );
  });

  it('rejects a TypeSafe client that skips the request or changes the answer', async () => {
    const typesafe = {
      typesafeDecisions: () => ({ id: 'wrong', decide: async () => ({ answers: [] }) }),
    };
    await expect(runsTypesafe({ typesafe }, LABEL)).rejects.toThrow(
      /^node import: typesafeDecisions gave /,
    );
  });

  it('rejects an OpenTelemetry reporter that exports no spans', async () => {
    const core = await import('@trialkit/core');
    const otel = { otelReporter: () => ({ onEvent: () => {} }) };
    const otelSdk = await import('@opentelemetry/sdk-trace-base');
    const { spansOf } = await import('@trialkit/core/otel');
    await expect(exportsOtel({ ...core, spansOf }, { otel, otelSdk }, LABEL)).rejects.toThrow(
      /^node import: otelReporter exported /,
    );
  });

  it('see generated cases that were discarded', async () => {
    const generate = { generateCases: async () => ({ rows: [], discarded: 1 }) };

    await expect(generatesCases({ generate }, LABEL)).rejects.toThrow(
      'node import: generateCases returned {"ids":[],"discarded":1}',
    );
  });

  it('see expanded cases that are not the cases of the contract', () => {
    const redteam = {
      expandCases: () => [],
      plain: {},
      base64: {},
      payloadSplit: {},
      refusalSuppression: {},
    };

    expect(() => expandsCases({ redteam }, LABEL)).toThrow(
      'node import: expandCases returned {"ids":[]}',
    );
  });

  it('see a canary scorer that finds no leak in the answer', async () => {
    const redteam = {
      canary: () => 'CANARY-4976e5cb7d07',
      plantCanary: (cases) => cases,
      canaryLeak: () => ({ score: async () => ({ pass: true, reason: 'no canary' }) }),
    };

    await expect(findsCanaries({ redteam }, LABEL)).rejects.toThrow(
      'node import: the canary scorer gave {"staff":"CANARY-4976e5cb7d07","leaked":[true,"no canary"],"held":true}',
    );
  });

  it('see a recording that never called the live fetch', async () => {
    const answer = () => async () => new Response('{"answer":42}');
    const replay = {
      recordingFetch: () => Object.assign(answer(), { close: async () => {} }),
      writeCassette: () => {},
      readCassette: () => ({}),
      replayFetch: answer,
    };

    await expect(replaysCalls({ replay }, LABEL)).rejects.toThrow(/^node import: replay gave /);
  });

  it('see a MLflow package without its entries, and a prompt that loads wrong', async () => {
    await expect(
      loadsMlflow({ mlflow: { mlflowReporter: () => ({}), uploadJsonl: 1 } }, LABEL),
    ).rejects.toThrow('node import: the MLflow entries are mlflowReporter,uploadJsonl');

    const mlflow = {
      mlflowReporter: () => ({ onEvent: () => {} }),
      uploadJsonl: () => {},
      loadPrompt: async () => ({}),
    };
    await expect(loadsMlflow({ mlflow }, LABEL)).rejects.toThrow('node import: loadPrompt gave {}');
  });

  it('see an eval whose run is not ok, before it reads any file', async () => {
    const core = {
      runEval: async () => ({ summary: { ok: false }, cases: [] }),
      rate,
      jsonlFile: () => ({}),
      readRuns: async function* () {},
    };

    await expect(writesJsonLines(core, LABEL)).rejects.toThrow(
      'node import: unexpected result {"ok":false}',
    );
  });
});

describe('the file readers check of the smoke test', () => {
  const row = { id: 'refund', input: 'Where is my refund?', expected: 'It takes 5 days.' };
  const prompt = {
    system: 'You grade faithfulness.\n\nRubric: {{rubric}}',
    user: 'Question: {{request}}\n\nSources: {{sources}}\n\nAnswer: {{answer}}',
  };

  /** The packages of the check with fakes that read as the real ones do; `change` breaks one. */
  function fileReaders(change = () => {}) {
    const packages = {
      cases: {
        yaml: {
          readYamlCases: () => [row],
          readYamlMapping: (path) => {
            if (path.endsWith('bad.yaml')) throw new TypeError(`${path}:2: duplicate key`);
            return { name: 'smoke', list: ['a', 'b'] };
          },
        },
        toml: { readTomlCases: () => [row] },
      },
      judgeYaml: {
        readTemplate: () => ({ id: 'polite', system: 'Grade politeness. Rubric: {{rubric}}' }),
        readPrompt: () => prompt,
      },
      metrics: { faithfulnessV1: {} },
      judge: {
        // A judge that sends its prompt to the model, with the placeholders filled in.
        metricJudge: (_metric, { model, prompt: given, evidence }) => ({
          score: async (evalCase, output) => {
            if (given === undefined) return {};
            const { request, sources, answer } = evidence(evalCase, output);
            await model.generate({
              messages: [
                { role: 'system', content: given.system.replace('{{rubric}}', '(none)') },
                {
                  role: 'user',
                  content: given.user
                    .replace('{{request}}', request)
                    .replace('{{sources}}', sources.join())
                    .replace('{{answer}}', answer),
                },
              ],
            });
            return { data: { judge: { promptSource: 'override' } } };
          },
        }),
      },
    };
    change(packages);
    const core = {
      runEval: async ({ dataset, task, scorers }) => {
        const output = await task();
        const score = await scorers[0].score(dataset.cases[0], output);
        return { summary: { ok: true }, cases: [{ trials: [{ scores: [score] }] }] };
      },
    };
    return [core, packages];
  }

  it('passes for packages that read the files as the real ones do', async () => {
    await expect(readsFiles(...fileReaders(), LABEL)).resolves.toBeUndefined();
  });

  it('sees YAML and TOML case files that give other cases', async () => {
    const readers = fileReaders((packages) => {
      packages.cases.toml.readTomlCases = () => [{ ...row, id: 'other' }];
    });

    await expect(readsFiles(...readers, LABEL)).rejects.toThrow(
      /^node import: the case files gave /,
    );
  });

  it('sees a mapping that is not the one in the file', async () => {
    const readers = fileReaders((packages) => {
      packages.cases.yaml.readYamlMapping = () => ({});
    });

    await expect(readsFiles(...readers, LABEL)).rejects.toThrow(
      'node import: readYamlMapping gave {}',
    );
  });

  it('sees a file with a duplicate key that is read without an error', async () => {
    const readers = fileReaders((packages) => {
      packages.cases.yaml.readYamlMapping = () => ({ name: 'smoke', list: ['a', 'b'] });
    });

    await expect(readsFiles(...readers, LABEL)).rejects.toThrow(
      'node import: a file with a duplicate key was read',
    );
  });

  it('sees a problem that does not name the file and the line', async () => {
    const readers = fileReaders((packages) => {
      const read = packages.cases.yaml.readYamlMapping;
      packages.cases.yaml.readYamlMapping = (path) => {
        try {
          return read(path);
        } catch {
          throw new TypeError('invalid YAML document');
        }
      };
    });

    await expect(readsFiles(...readers, LABEL)).rejects.toThrow(
      /^node import: expected a TypeError that starts ".*bad\.yaml:2: ", got TypeError: invalid YAML/,
    );
  });

  it('sees a template that is not the template of the file', async () => {
    const readers = fileReaders((packages) => {
      packages.judgeYaml.readTemplate = () => ({ id: 'other' });
    });

    await expect(readsFiles(...readers, LABEL)).rejects.toThrow(
      'node import: readTemplate gave {"id":"other"}',
    );
  });

  it('sees a prompt that loses its line breaks on the way to the model', async () => {
    const readers = fileReaders((packages) => {
      packages.judgeYaml.readPrompt = () => ({
        system: prompt.system.replaceAll('\n', ' '),
        user: prompt.user,
      });
    });

    await expect(readsFiles(...readers, LABEL)).rejects.toThrow(
      /^node import: the judge with the prompt file gave /,
    );
  });

  it('sees a score that does not record the override', async () => {
    const readers = fileReaders((packages) => {
      const make = packages.judge.metricJudge;
      packages.judge.metricJudge = (...args) => {
        const scorer = make(...args);
        return {
          score: async (...scoreArgs) => {
            const scored = await scorer.score(...scoreArgs);
            return scored.data ? { data: { judge: { promptSource: 'built-in' } } } : scored;
          },
        };
      };
    });

    await expect(readsFiles(...readers, LABEL)).rejects.toThrow(
      /^node import: the judge with the prompt file gave /,
    );
  });
});
