import { describe, expect, it } from 'vitest';
import { metricJudge } from '../src/index.js';
import { entityCoverageV1, transcriptFidelityV1 } from '../src/metrics.js';
import { aCase, fakeContext, fakeModel, verdictText } from './helpers.js';

describe('entity coverage and transcript fidelity', () => {
  it('sends the reference entities and records a fail', async () => {
    const model = fakeModel([verdictText(false, 'The Sol kettle is missing.')]);
    const judge = metricJudge(entityCoverageV1, { model });
    const score = await judge.score({
      evalCase: aCase('kiosk', 'input'),
      output: {
        request: 'What does the Nara kiosk sell?',
        reference: 'The Nara kiosk sells the Sol kettle.',
        sources: ['The Nara kiosk sells tea.'],
      },
      ctx: fakeContext(),
    });
    expect([judge.name, judge.version]).toEqual(['entity-coverage', 'entity-coverage@1:reply2']);
    expect(score).toMatchObject({ value: 0, pass: false, reason: 'The Sol kettle is missing.' });
    expect(model.systemPrompt()).toContain('named entity');
    expect(model.userPrompt()).toContain('Sol kettle');
    expect(model.userPrompt()).toContain('The Nara kiosk sells tea.');
    expect(model.requests).toHaveLength(1);
  });

  it('sends both transcripts and records a pass', async () => {
    const model = fakeModel([verdictText(true, 'Only the contraction differs.')]);
    const judge = metricJudge(transcriptFidelityV1, {
      model,
      rubric: 'Treat a contraction as the same words.',
    });
    const score = await judge.score({
      evalCase: aCase('gate', 'input'),
      output: {
        reference: 'Do not open the gate.',
        answer: "Don't open the gate.",
      },
      ctx: fakeContext(),
    });
    expect([judge.name, judge.version]).toEqual([
      'transcript-fidelity',
      'transcript-fidelity@1:reply2',
    ]);
    expect(score).toMatchObject({ value: 1, pass: true, reason: 'Only the contraction differs.' });
    expect(model.systemPrompt()).toContain('heard transcript');
    expect(model.systemPrompt()).toContain('Treat a contraction as the same words.');
    expect(model.userPrompt()).toContain('Do not open the gate.');
    expect(model.userPrompt()).toContain("Don't open the gate.");
    expect(model.userPrompt()).not.toContain('<request>');
    expect(model.requests).toHaveLength(1);
  });
});
