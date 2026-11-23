import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeEvent, InvalidEvent } from '../src/read/decode.js';

const times: { time: string; valid: boolean }[] = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/read-runs/cli-times.json', import.meta.url), 'utf8'),
);

const common = { schemaVersion: 1, runId: 'r1', time: '2026-10-01T10:00:00.000Z' };
const dataset = { id: 'tickets', hash: 'sha256:abc', size: 3 };
const policy = { trials: 3, verdict: 'majority', earlyStop: false, errorRetries: 1 };

/** Each builder gives a valid event of its type. `over` replaces members, `undefined` removes one. */
const runStarted = (over: Record<string, unknown> = {}) => ({
  ...common,
  type: 'RunStarted',
  evalName: 'classify',
  dataset,
  library: { name: '@trialkit/core', version: '0.0.0' },
  policy,
  labels: { model: 'm' },
  ...over,
});
const score = (over: Record<string, unknown> = {}) => ({
  name: 'exact',
  version: '1',
  value: 1,
  pass: true,
  ...over,
});
const trialCompleted = (over: Record<string, unknown> = {}) => ({
  ...common,
  type: 'TrialCompleted',
  caseId: 'a',
  trial: 1,
  outcome: 'pass',
  durationMs: 12,
  scores: [score()],
  ...over,
});
const caseStarted = (over: Record<string, unknown> = {}) => ({
  ...common,
  type: 'CaseStarted',
  caseId: 'a',
  tags: ['t'],
  ...over,
});
const caseCompleted = (over: Record<string, unknown> = {}) => ({
  ...common,
  type: 'CaseCompleted',
  caseId: 'a',
  outcome: 'pass',
  passes: 3,
  failures: 0,
  errors: 0,
  ...over,
});
const checkCompleted = (over: Record<string, unknown> = {}) => ({
  ...common,
  type: 'CheckCompleted',
  name: 'rate',
  outcome: 'pass',
  ...over,
});
const runCompleted = (over: Record<string, unknown> = {}) => ({
  ...common,
  type: 'RunCompleted',
  summary: { ok: true },
  ...over,
});

/** The reader hands over an object that follows the schema; the tests hand over what they want. */
const decode = (event: object) => decodeEvent(event as never);

/** What `decodeEvent` gives for `trialCompleted()` with one score: the score has `over` added. */
const decodedTrial = (over: Record<string, unknown>) => ({
  type: 'TrialCompleted',
  runId: 'r1',
  caseId: 'a',
  trial: 1,
  outcome: 'pass',
  durationMs: 12,
  usage: null,
  scores: [{ name: 'exact', version: '1', value: 1, pass: true, judge: {}, ...over }],
});

describe('decodeEvent', () => {
  it.each(times)('validates shared event time $time', ({ time, valid }) => {
    for (const event of [runStarted({ time }), runCompleted({ time })]) {
      if (valid) expect(() => decode(event)).not.toThrow();
      else expect(() => decode(event)).toThrow(/invalid time/);
    }
  });

  describe('a valid event', () => {
    it('gives the fields of RunStarted, and config and configHash only when the event has them', () => {
      expect(decode(runStarted())).toStrictEqual({
        type: 'RunStarted',
        runId: 'r1',
        time: '2026-10-01T10:00:00.000Z',
        evalName: 'classify',
        dataset,
        policy,
        labels: { model: 'm' },
      });
      const config = { model: 'gpt-5.2', sampling: { temperature: 0.2 } };
      expect(decode(runStarted({ config, configHash: 'sha256:0123' }))).toMatchObject({
        config,
        configHash: 'sha256:0123',
      });
      // An absent member is not a member with the value `undefined`.
      const bare = decode(runStarted());
      expect(Object.hasOwn(bare, 'config')).toBe(false);
      expect(Object.hasOwn(bare, 'configHash')).toBe(false);
    });

    it.each([
      ['all', 'all'],
      ['majority', 'majority'],
      ['a number of passes', { atLeast: 2 }],
    ])('reads the verdict of the policy: %s', (_name, verdict) => {
      expect(decode(runStarted({ policy: { ...policy, verdict } }))).toMatchObject({
        policy: { trials: 3, verdict, earlyStop: false, errorRetries: 1 },
      });
    });

    it('accepts a policy of one trial with no retries, and a case of zero passes', () => {
      expect(
        decode(runStarted({ policy: { ...policy, trials: 1, errorRetries: 0 } })),
      ).toMatchObject({ policy: { trials: 1, errorRetries: 0 } });
      expect(decode(caseCompleted({ passes: 0 }))).toMatchObject({ record: { passes: 0 } });
    });

    it('gives the fields of TrialCompleted, and an error as `<name>: <message>`', () => {
      expect(decode(trialCompleted())).toStrictEqual(decodedTrial({}));
      const failed = decode(
        trialCompleted({
          outcome: 'error',
          usage: { inputTokens: 5 },
          error: { name: 'TypeError', message: 'bad', stack: 'at x' },
        }),
      );
      expect(failed).toMatchObject({ usage: { input: 5, output: 0 }, error: 'TypeError: bad' });
      expect(decode(trialCompleted({ usage: { outputTokens: 7 } }))).toMatchObject({
        usage: { input: 0, output: 7 },
      });
    });

    it('keeps the reason of a score, and the judge fields that are strings', () => {
      const data = {
        judge: {
          template: 'classifier@1',
          model: 'fake:judge',
          promptHash: 'sha256:1',
          other: 'x',
        },
        extra: 1,
      };
      // A record without a prompt source is one from before the field: its prompt is built-in.
      const judge = {
        template: 'classifier@1',
        model: 'fake:judge',
        promptHash: 'sha256:1',
        promptSource: 'built-in',
      };
      expect(decode(trialCompleted({ scores: [score({ reason: 'right', data })] }))).toStrictEqual(
        decodedTrial({ reason: 'right', judge }),
      );
      // The data of a score is free-form: whatever is not a string, or not there, is left out.
      const withData = (value: unknown) =>
        decode(trialCompleted({ scores: [score({ data: value })] }));
      expect(withData({ judge: { template: 5, model: 'm' } })).toStrictEqual(
        decodedTrial({ judge: { model: 'm' } }),
      );
      expect(withData({ judge: 'text' })).toStrictEqual(decodedTrial({}));
      expect(withData('text')).toStrictEqual(decodedTrial({}));
      expect(withData(undefined)).toStrictEqual(decodedTrial({}));
    });

    it('keeps the prompt source of a judge, and takes a record without one for built-in', () => {
      const decoded = (judge: Record<string, unknown>) =>
        decode(trialCompleted({ scores: [score({ data: { judge } })] }));
      const sourceIs = (source: string) => ({ scores: [{ judge: { promptSource: source } }] });
      const record = { template: 'faithfulness@1', model: 'm', promptHash: 'sha256:1' };
      expect(decoded(record)).toMatchObject(sourceIs('built-in'));
      expect(decoded({ ...record, promptSource: 'built-in' })).toMatchObject(sourceIs('built-in'));
      expect(decoded({ ...record, promptSource: 'override' })).toMatchObject(sourceIs('override'));
      // Whatever is no string is left out, as for the other fields: the record is then old.
      expect(decoded({ ...record, promptSource: 5 })).toMatchObject(sourceIs('built-in'));
      expect(decoded({ ...record, promptSource: null })).toMatchObject(sourceIs('built-in'));
      // A source that a later writer adds is kept as it is.
      expect(decoded({ ...record, promptSource: 'file' })).toMatchObject(sourceIs('file'));
      // Without a template there is no judge to take for built-in.
      expect(decoded({ model: 'm', promptHash: 'sha256:1' })).toStrictEqual(
        decodedTrial({ judge: { model: 'm', promptHash: 'sha256:1' } }),
      );
    });

    it('accepts the scores 0 and 1, and a duration of 0', () => {
      const decoded = decode(
        trialCompleted({ durationMs: 0, scores: [score({ value: 0, pass: false }), score()] }),
      );
      expect(decoded).toMatchObject({
        durationMs: 0,
        scores: [{ value: 0, pass: false }, { value: 1 }],
      });
    });

    it('gives the case and the check, with a reason, an input hash and a tag list only when present', () => {
      expect(decode(caseStarted())).toStrictEqual({
        type: 'CaseStarted',
        runId: 'r1',
        caseId: 'a',
        tags: ['t'],
      });
      expect(decode(caseCompleted())).toStrictEqual({
        type: 'CaseCompleted',
        runId: 'r1',
        record: { caseId: 'a', outcome: 'pass', passes: 3, failures: 0, errors: 0 },
      });
      expect(decode(caseCompleted({ reason: 'why', inputHash: 'sha256:9' }))).toStrictEqual({
        type: 'CaseCompleted',
        runId: 'r1',
        record: {
          caseId: 'a',
          outcome: 'pass',
          passes: 3,
          failures: 0,
          errors: 0,
          reason: 'why',
          inputHash: 'sha256:9',
        },
      });
      expect(decode(checkCompleted())).toStrictEqual({
        type: 'CheckCompleted',
        runId: 'r1',
        record: { name: 'rate', outcome: 'pass' },
      });
      expect(decode(checkCompleted({ outcome: 'skip', reason: 'why' }))).toStrictEqual({
        type: 'CheckCompleted',
        runId: 'r1',
        record: { name: 'rate', outcome: 'skip', reason: 'why' },
      });
    });

    it.each(['pass', 'fail', 'error', 'skip', 'xfail', 'xpass'])(
      'accepts the case outcome %s',
      (outcome) => {
        expect(decode(caseCompleted({ outcome }))).toMatchObject({ record: { outcome } });
      },
    );

    it.each(['pass', 'fail', 'error', 'skip'])('accepts the check outcome %s', (outcome) => {
      expect(decode(checkCompleted({ outcome }))).toMatchObject({ record: { outcome } });
    });

    it.each(['pass', 'fail', 'error'])('accepts the trial outcome %s', (outcome) => {
      expect(decode(trialCompleted({ outcome }))).toMatchObject({ outcome });
    });

    it('gives ok, and stoppedBy only when the run stopped early, also for a reason of a later writer', () => {
      expect(decode(runCompleted())).toStrictEqual({ type: 'RunCompleted', runId: 'r1', ok: true });
      expect(
        decode(runCompleted({ summary: { ok: false, stoppedBy: 'tokenBudget' } })),
      ).toStrictEqual({
        type: 'RunCompleted',
        runId: 'r1',
        ok: false,
        stoppedBy: 'tokenBudget',
      });
      expect(
        decode(runCompleted({ summary: { ok: false, stoppedBy: 'a-new-reason' } })),
      ).toMatchObject({
        stoppedBy: 'a-new-reason',
      });
    });

    it.each(['TrialStarted', 'AttachmentAdded', 'FutureEvent'])(
      'gives nothing for %s, which no report uses',
      (type) => {
        expect(decode({ ...common, type })).toBeUndefined();
      },
    );
  });

  describe('an invalid event', () => {
    const dataSet = (over: Record<string, unknown>) =>
      runStarted({ dataset: { ...dataset, ...over } });
    const policyOf = (over: Record<string, unknown>) =>
      runStarted({ policy: { ...policy, ...over } });
    const scoreOf = (over: Record<string, unknown>) => trialCompleted({ scores: [score(over)] });

    it.each([
      // RunStarted
      ['a time that is no time', runStarted({ time: 'yesterday' }), 'RunStarted: invalid time'],
      ['a time that is no string', runStarted({ time: 5 }), 'RunStarted: invalid time'],
      ['no time', runStarted({ time: undefined }), 'RunStarted: invalid time'],
      [
        'an eval name that is no string',
        runStarted({ evalName: 5 }),
        'RunStarted: invalid evalName',
      ],
      [
        'no dataset',
        runStarted({ dataset: undefined }),
        'RunStarted: invalid dataset: not an object',
      ],
      ['a dataset list', runStarted({ dataset: [] }), 'RunStarted: invalid dataset: not an object'],
      ['a dataset id that is no string', dataSet({ id: 5 }), 'RunStarted: invalid dataset.id'],
      [
        'a dataset hash that is no string',
        dataSet({ hash: 5 }),
        'RunStarted: invalid dataset.hash',
      ],
      ['a negative dataset size', dataSet({ size: -1 }), 'RunStarted: invalid dataset.size'],
      ['a fractional dataset size', dataSet({ size: 1.5 }), 'RunStarted: invalid dataset.size'],
      ['a dataset size that is text', dataSet({ size: '3' }), 'RunStarted: invalid dataset.size'],
      ['no policy', runStarted({ policy: undefined }), 'RunStarted: invalid policy: not an object'],
      ['zero trials', policyOf({ trials: 0 }), 'RunStarted: invalid policy.trials'],
      [
        'a fractional number of trials',
        policyOf({ trials: 1.5 }),
        'RunStarted: invalid policy.trials',
      ],
      [
        'no verdict',
        policyOf({ verdict: undefined }),
        'RunStarted: invalid policy.verdict: not an object',
      ],
      [
        'a verdict that is another text',
        policyOf({ verdict: 'some' }),
        'RunStarted: invalid policy.verdict: not an object',
      ],
      [
        'a verdict of zero passes',
        policyOf({ verdict: { atLeast: 0 } }),
        'RunStarted: invalid policy.verdict.atLeast',
      ],
      [
        'a verdict with text passes',
        policyOf({ verdict: { atLeast: 'x' } }),
        'RunStarted: invalid policy.verdict.atLeast',
      ],
      [
        'a verdict object without passes',
        policyOf({ verdict: {} }),
        'RunStarted: invalid policy.verdict.atLeast',
      ],
      [
        'an early stop that is no boolean',
        policyOf({ earlyStop: 'yes' }),
        'RunStarted: invalid policy.earlyStop',
      ],
      [
        'negative error retries',
        policyOf({ errorRetries: -1 }),
        'RunStarted: invalid policy.errorRetries',
      ],
      ['no labels', runStarted({ labels: undefined }), 'RunStarted: invalid labels: not an object'],
      [
        'a label that is a number',
        runStarted({ labels: { model: 'm', n: 1 } }),
        'RunStarted: invalid label "n"',
      ],
      [
        'a label that is null',
        runStarted({ labels: { model: null } }),
        'RunStarted: invalid label "model"',
      ],
      [
        'a config that is no object',
        runStarted({ config: 'x' }),
        'RunStarted: invalid config: not an object',
      ],
      [
        'a config that is null',
        runStarted({ config: null }),
        'RunStarted: invalid config: not an object',
      ],
      ['an empty config hash', runStarted({ configHash: '' }), 'RunStarted: invalid configHash'],
      [
        'a config hash that is no string',
        runStarted({ configHash: 5 }),
        'RunStarted: invalid configHash',
      ],
      [
        'a config hash that is null',
        runStarted({ configHash: null }),
        'RunStarted: invalid configHash',
      ],
      // TrialCompleted
      [
        'a trial of a case that is no string',
        trialCompleted({ caseId: 5 }),
        'TrialCompleted: invalid caseId',
      ],
      ['trial 0', trialCompleted({ trial: 0 }), 'TrialCompleted: invalid trial'],
      ['a fractional trial', trialCompleted({ trial: 1.5 }), 'TrialCompleted: invalid trial'],
      ['the outcome skip', trialCompleted({ outcome: 'skip' }), 'TrialCompleted: invalid outcome'],
      ['no outcome', trialCompleted({ outcome: undefined }), 'TrialCompleted: invalid outcome'],
      [
        'a negative duration',
        trialCompleted({ durationMs: -1 }),
        'TrialCompleted: invalid durationMs',
      ],
      [
        'an infinite duration',
        trialCompleted({ durationMs: Number.POSITIVE_INFINITY }),
        'TrialCompleted: invalid durationMs',
      ],
      [
        'a duration that is text',
        trialCompleted({ durationMs: '5' }),
        'TrialCompleted: invalid durationMs',
      ],
      ['no scores', trialCompleted({ scores: undefined }), 'TrialCompleted: invalid scores'],
      ['scores that are no list', trialCompleted({ scores: {} }), 'TrialCompleted: invalid scores'],
      [
        'a score that is no object',
        trialCompleted({ scores: ['x'] }),
        'TrialCompleted: invalid score: not an object',
      ],
      [
        'a score name that is no string',
        scoreOf({ name: 5 }),
        'TrialCompleted: invalid score name',
      ],
      [
        'a score version that is no string',
        scoreOf({ version: 1 }),
        'TrialCompleted: invalid score version',
      ],
      ['a score value above 1', scoreOf({ value: 1.5 }), 'TrialCompleted: invalid score value'],
      ['a negative score value', scoreOf({ value: -0.1 }), 'TrialCompleted: invalid score value'],
      [
        'a score value that is text',
        scoreOf({ value: '1' }),
        'TrialCompleted: invalid score value',
      ],
      [
        'a score pass that is no boolean',
        scoreOf({ pass: 'yes' }),
        'TrialCompleted: invalid score pass',
      ],
      [
        'a score reason that is no string',
        scoreOf({ reason: 5 }),
        'TrialCompleted: invalid score reason',
      ],
      [
        'a score reason that is null',
        scoreOf({ reason: null }),
        'TrialCompleted: invalid score reason',
      ],
      [
        'usage that is no object',
        trialCompleted({ usage: 5 }),
        'TrialCompleted: invalid usage: not an object',
      ],
      [
        'negative input tokens',
        trialCompleted({ usage: { inputTokens: -1, outputTokens: 1 } }),
        'TrialCompleted: invalid usage',
      ],
      [
        'input tokens that are text',
        trialCompleted({ usage: { inputTokens: 'x', outputTokens: 1 } }),
        'TrialCompleted: invalid usage',
      ],
      [
        'output tokens that are text',
        trialCompleted({ usage: { inputTokens: 1, outputTokens: 'x' } }),
        'TrialCompleted: invalid usage',
      ],
      [
        'fractional output tokens',
        trialCompleted({ usage: { outputTokens: 1.5 } }),
        'TrialCompleted: invalid usage',
      ],
      [
        'an error that is no object',
        trialCompleted({ error: 'boom' }),
        'TrialCompleted: invalid error: not an object',
      ],
      [
        'an error name that is no string',
        trialCompleted({ error: { name: 5, message: 'm' } }),
        'TrialCompleted: invalid error.name',
      ],
      [
        'an error message that is no string',
        trialCompleted({ error: { name: 'E', message: 5 } }),
        'TrialCompleted: invalid error.message',
      ],
      // CaseStarted and CaseCompleted
      [
        'a started case that is no string',
        caseStarted({ caseId: 5 }),
        'CaseStarted: invalid caseId',
      ],
      ['tags that are no list', caseStarted({ tags: 't' }), 'CaseStarted: invalid tags'],
      ['a tag that is no string', caseStarted({ tags: ['t', 5] }), 'CaseStarted: invalid tags'],
      [
        'a completed case that is no string',
        caseCompleted({ caseId: 5 }),
        'CaseCompleted: invalid caseId',
      ],
      [
        'an unknown case outcome',
        caseCompleted({ outcome: 'maybe' }),
        'CaseCompleted: invalid outcome',
      ],
      ['negative passes', caseCompleted({ passes: -1 }), 'CaseCompleted: invalid passes'],
      ['fractional failures', caseCompleted({ failures: 0.5 }), 'CaseCompleted: invalid failures'],
      ['errors that are text', caseCompleted({ errors: '0' }), 'CaseCompleted: invalid errors'],
      [
        'a case reason that is no string',
        caseCompleted({ reason: 5 }),
        'CaseCompleted: invalid reason',
      ],
      [
        'a case reason that is null',
        caseCompleted({ reason: null }),
        'CaseCompleted: invalid reason',
      ],
      ['an empty input hash', caseCompleted({ inputHash: '' }), 'CaseCompleted: invalid inputHash'],
      [
        'an input hash that is no string',
        caseCompleted({ inputHash: 5 }),
        'CaseCompleted: invalid inputHash',
      ],
      // CheckCompleted
      [
        'a check name that is no string',
        checkCompleted({ name: 5 }),
        'CheckCompleted: invalid name',
      ],
      [
        'the check outcome xfail',
        checkCompleted({ outcome: 'xfail' }),
        'CheckCompleted: invalid outcome',
      ],
      [
        'a check reason that is no string',
        checkCompleted({ reason: 5 }),
        'CheckCompleted: invalid reason',
      ],
      // RunCompleted
      [
        'no summary',
        runCompleted({ summary: undefined }),
        'RunCompleted: invalid summary: not an object',
      ],
      [
        'an ok that is no boolean',
        runCompleted({ summary: { ok: 'yes' } }),
        'RunCompleted: invalid summary.ok',
      ],
      ['no ok', runCompleted({ summary: {} }), 'RunCompleted: invalid summary.ok'],
      [
        'a stoppedBy that is no string',
        runCompleted({ summary: { ok: false, stoppedBy: 5 } }),
        'RunCompleted: invalid summary.stoppedBy',
      ],
      [
        'an empty stoppedBy',
        runCompleted({ summary: { ok: false, stoppedBy: '' } }),
        'RunCompleted: invalid summary.stoppedBy',
      ],
    ])('refuses %s', (_name, event, problem) => {
      expect(() => decode(event)).toThrow(new InvalidEvent(problem));
    });

    it('refuses a config that canonical JSON cannot write, and says why', () => {
      const event = runStarted({ config: { size: 2n } });
      expect(() => decode(event)).toThrow(InvalidEvent);
      expect(() => decode(event)).toThrow(/^RunStarted: invalid config: \S/);
    });

    it('lets another error pass: a bug is not a problem with a line', () => {
      const broken = runStarted();
      Object.defineProperty(broken, 'evalName', {
        get() {
          throw new RangeError('the getter failed');
        },
      });
      expect(() => decode(broken)).toThrow(new RangeError('the getter failed'));
    });
  });
});
