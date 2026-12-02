// The wiring of the eval, with no model and no network: scorers, what the judge sees, labels, and
// how `TRIALKIT_CASSETTES` picks the models.
import { fromFunction, type ModelClient, runEval } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { labeledSummaries } from '../evals/calibration.ts';
import { cassetteMode, evalSetup, liveJudge } from '../evals/setup.ts';
import { runLabels, triageEval } from '../evals/triage.eval.ts';
import type { ModelTarget } from '../src/model.ts';
import { triageTicket } from '../src/triage.ts';
import { fakeOpenAI } from './fake-openai.ts';

/** The app's real client against a backend that always triages as billing, priority 3. */
const target: ModelTarget = {
  id: 'fake:m',
  model: 'm',
  client: fakeOpenAI(() => ({
    content: '{"category":"billing","priority":3,"summary":"Charged twice in March."}',
  })),
};

/** A judge that passes everything, and keeps the prompts that it got. */
function passingJudge(prompts: string[] = []): ModelClient {
  return fromFunction('fake:judge', async ({ messages }) => {
    prompts.push(messages.map(({ content }) => content).join('\n'));
    return { text: '{"reason":"Faithful.","pass":true}', model: 'fake-1' };
  });
}

describe('triageEval', () => {
  it('scores category and priority, and the summary only when it gets a judge model', () => {
    const names = (judge?: ModelClient) =>
      triageEval(target, judge).scorers.map((scorer) => scorer.name);
    expect(names()).toEqual(['category', 'priority']);
    expect(names(passingJudge())).toEqual(['category', 'priority', 'summary']);
  });

  it('scores a case: category exactly, priority with one step of tolerance, summary by the judge', async () => {
    // The dataset expects billing and priority 2. The backend says billing and 3: one step off.
    const result = await runEval(triageEval(target, passingJudge()), {
      filter: (evalCase) => evalCase.id === 'double-charge',
    });
    const trial = result.cases.find((c) => c.caseId === 'double-charge')?.trials[0];
    expect(trial?.scores.map(({ name, pass }) => [name, pass])).toEqual([
      ['category', true],
      ['priority', true],
      ['summary', true],
    ]);
    expect(trial?.scores.find((score) => score.name === 'priority')?.value).toBeCloseTo(2 / 3);
  });

  it('fails the case when the category is wrong', async () => {
    const wrong: ModelTarget = {
      ...target,
      client: fakeOpenAI(() => ({ content: '{"category":"bug","priority":2,"summary":"Twice."}' })),
    };
    const result = await runEval(triageEval(wrong), {
      filter: (evalCase) => evalCase.id === 'double-charge',
    });
    expect(result.cases.find((c) => c.caseId === 'double-charge')?.outcome).toBe('fail');
  });

  it('shows the judge the ticket and the summary, and no reference answer', async () => {
    const prompts: string[] = [];
    await runEval(triageEval(target, passingJudge(prompts)), {
      filter: (evalCase) => evalCase.id === 'double-charge',
    });
    expect(prompts).toHaveLength(3); // one call for each of the 3 trials
    expect(prompts[0]).toContain('I was charged twice for my March invoice');
    expect(prompts[0]).toContain('Charged twice in March.');
    // The dataset's expected category is "billing". The judge grades a summary, so it never sees it.
    expect(prompts[0]).not.toContain('billing');
  });
});

describe('summary labels', () => {
  it('has one id per label, both verdicts, and no passing summary over the word limit', () => {
    const ids = labeledSummaries.map(({ evalCase }) => evalCase.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(labeledSummaries.some(({ label }) => label === true)).toBe(true);
    expect(labeledSummaries.some(({ label }) => label === false)).toBe(true);
    for (const { evalCase, output, label } of labeledSummaries) {
      const words = output.summary.split(/\s+/).length;
      if (label) expect(words, evalCase.id).toBeLessThanOrEqual(15);
    }
  });
});

describe('runLabels', () => {
  it('records the model and the prompt, and the judge only when there is one', () => {
    expect(runLabels(target, passingJudge(), {})).toMatchObject({
      model: 'fake:m',
      judge: 'fake:judge',
      env: 'local',
    });
    expect(runLabels(target, undefined, {})).not.toHaveProperty('judge');
  });
});

describe('TRIALKIT_CASSETTES', () => {
  it('is live when unset, and rejects a value that is not record or replay', () => {
    expect(cassetteMode({})).toBeUndefined();
    expect(cassetteMode({ TRIALKIT_OFFLINE: '1', TRIALKIT_CASSETTES: 'record' })).toBe('replay');
    expect(
      cassetteMode({ TRIALKIT_OFFLINE: '1', TRIALKIT_LIVE: '1', TRIALKIT_CASSETTES: 'record' }),
    ).toBe('replay');
    expect(() =>
      liveJudge({ TRIALKIT_OFFLINE: '1', TRIALKIT_LIVE: '1', OPENROUTER_API_KEY: 'present' }),
    ).toThrow('TRIALKIT_OFFLINE');
    expect(cassetteMode({ TRIALKIT_CASSETTES: 'record' })).toBe('record');
    expect(() => cassetteMode({ TRIALKIT_CASSETTES: 'on' })).toThrow('"record" or "replay"');
  });

  it('replays without any key, and labels the model and the judge `replay:`', () => {
    const { target: replayed, judge } = evalSetup('openrouter:z-ai/glm-5.3-flash', {
      TRIALKIT_CASSETTES: 'replay',
    });
    expect(replayed.id).toBe('replay:openrouter:z-ai/glm-5.3-flash');
    expect(replayed.model).toBe('z-ai/glm-5.3-flash');
    expect(judge.id).toBe('replay:openrouter:anthropic/claude-haiku-5.5');
  });

  it('takes the judge model from TRIAGE_JUDGE_MODEL', () => {
    const { judge } = evalSetup('openrouter:z-ai/glm-5.3-flash', {
      TRIALKIT_CASSETTES: 'replay',
      TRIAGE_JUDGE_MODEL: 'openrouter:z-ai/glm-5.3-flash',
    });
    expect(judge.id).toBe('replay:openrouter:z-ai/glm-5.3-flash');
  });

  it('needs the key of the provider for a live run', () => {
    expect(() => evalSetup('openrouter:z-ai/glm-5.3-flash', {})).toThrow('set OPENROUTER_API_KEY');
  });

  it('fails a ticket that has no recording with a 404 that names the cassette of the model', async () => {
    const { target: replayed } = evalSetup('openrouter:z-ai/glm-5.3-flash', {
      TRIALKIT_CASSETTES: 'replay',
    });
    await expect(triageTicket('a ticket nobody recorded', replayed)).rejects.toThrow(
      /404.*openrouter-z-ai-glm-5\.3-flash\.json/s,
    );
  });

  it('returns an offline 404 when the model has no cassette', async () => {
    const { target: replayed } = evalSetup('openrouter:unrecorded-model', {
      TRIALKIT_CASSETTES: 'replay',
    });
    await expect(triageTicket('a ticket nobody recorded', replayed)).rejects.toThrow(
      /404.*openrouter-unrecorded-model\.json.*pnpm record/s,
    );
  });
});
