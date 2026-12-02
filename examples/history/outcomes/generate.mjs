import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineEval, infrastructureError, runEval } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { recordingFetch, replayFetch } from '@trialkit/replay';
import { writeCassette } from '@trialkit/replay/node';
import { exact } from '@trialkit/scorers';

export const outcomesDir = fileURLToPath(new URL('.', import.meta.url));
export const histories = ['base', 'regression', 'provider-outage', 'replay-miss'];
const inputs = JSON.parse(readFileSync(new URL('./inputs.json', import.meta.url), 'utf8'));
const url = 'https://outcomes.invalid/v1/classify';
const hint = 'Record the changed request again, then commit the cassette.';

/** A fake provider. No branch calls fetch or opens a socket. */
function fakeFetch(outcome) {
  return async (_url, init) => {
    const input = JSON.parse(init.body);
    const evalCase = inputs.cases.find(({ input: original }) => original === input.ticket);
    if (outcome === 'provider-outage' && evalCase.id === 'login') {
      return new Response('Provider unavailable', { status: 503 });
    }
    const category =
      outcome === 'regression' && evalCase.id === 'refund' ? 'other' : evalCase.expected;
    return Response.json({ category });
  };
}

/** Keep error names, messages and causes, but no machine-specific frames. */
function withoutStack({ name, message, cause }) {
  return { name, message, ...(cause && { cause: withoutStack(cause) }) };
}

export function withoutStacks(reporter) {
  return {
    onEvent: (event, signal) =>
      reporter.onEvent(
        event.type === 'TrialCompleted' && event.error
          ? { ...event, error: withoutStack(event.error) }
          : event,
        signal,
      ),
    close: () => reporter.close?.(),
  };
}

/** Only volatile metadata changes. Outcomes, hashes, counts and error messages come from core. */
function historyReporter(root, outcome) {
  const runId = `pr-outcomes-${outcome}`;
  const path = join(root, outcome, `${runId}.jsonl`);
  rmSync(path, { force: true });
  const reporter = jsonlFile({ path });
  return withoutStacks({
    onEvent(event, signal) {
      const stable = {
        ...event,
        runId,
        time: outcome === 'base' ? '2026-11-27T00:00:00.000Z' : '2026-11-27T00:01:00.000Z',
      };
      if (stable.type === 'TrialCompleted') stable.durationMs = 0;
      if (stable.type === 'RunCompleted') stable.summary = { ...stable.summary, durationMs: 0 };
      return reporter.onEvent(stable, signal);
    },
    close: () => reporter.close?.(),
  });
}

/** Build the cassette and real base/head histories entirely through fake HTTP and replay. */
export async function generateOutcomes(root = outcomesDir) {
  const cassette = [];
  const results = {};
  for (const outcome of histories) {
    const record = outcome === 'base' ? recordingFetch(fakeFetch(outcome), cassette) : undefined;
    const fetchImpl =
      record ?? (outcome === 'replay-miss' ? replayFetch(cassette, { hint }) : fakeFetch(outcome));
    const loginPrompt = outcome === 'replay-miss' ? inputs.editedPrompt : inputs.prompt;
    results[outcome] = await runEval(
      defineEval({
        name: 'pr-outcomes',
        dataset: { cases: inputs.cases },
        task: async (input, ctx) => {
          const response = await fetchImpl(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              prompt: ctx.caseId === 'login' ? loginPrompt : inputs.prompt,
              ticket: input,
            }),
            signal: ctx.signal,
          });
          if (!response.ok) {
            throw infrastructureError(
              new Error(`HTTP ${response.status}: ${await response.text()}`),
            );
          }
          return (await response.json()).category;
        },
        scorers: [exact({ name: 'category' })],
        trials: 3,
        verdict: 'majority',
        earlyStop: false,
      }),
      {
        config: { loginPrompt },
        labels: { model: 'local:fake-model' },
        reporters: [historyReporter(root, outcome)],
      },
    );
    await record?.close();
    if (results[outcome].reporterErrors.length > 0) {
      throw new Error(
        `Could not write ${outcome}: ${JSON.stringify(results[outcome].reporterErrors)}`,
      );
    }
  }
  await writeCassette(join(root, 'cassette.json'), cassette);
  return results;
}

if (import.meta.main) {
  await generateOutcomes();
  process.stdout.write('Wrote the offline PR outcome cassette and histories. No network calls.\n');
}
