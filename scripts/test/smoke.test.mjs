import { describe, expect, it } from 'vitest';
import {
  generatesCases,
  importsOtel,
  loadsMlflow,
  replaysCalls,
  runsModelAdapter,
  runsScorersAndJudges,
  runsSuite,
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
      createSuite: () => ({ name: 'suite', tests, close: async () => {} }),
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

  it('see generated cases that were discarded', async () => {
    const generate = { generateCases: async () => ({ rows: [], discarded: 1 }) };

    await expect(generatesCases({ generate }, LABEL)).rejects.toThrow(
      'node import: generateCases returned {"ids":[],"discarded":1}',
    );
  });

  it('see a recording that never called the live fetch', async () => {
    const answer = () => async () => new Response('{"answer":42}');
    const replay = {
      recordingFetch: answer,
      saveCassette: () => {},
      loadCassette: () => ({}),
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
