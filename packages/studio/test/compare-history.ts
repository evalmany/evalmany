// Real runs for the comparison tests: `runEval` with a fake task writes JSON Lines files, and
// `readHistory` reads them, as the studio server does with `eval-studio/`.

import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runEval, type Scorer } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { type HistoryRun, readHistory } from 'trialkit';
import { vi } from 'vitest';

type Step = 'pass' | 'fail' | 'error';

export interface Recording {
  /** The start time of the run, ISO 8601. */
  time: string;
  /** Per case id, what its one trial does. The script also lists the cases of the run. */
  script: Record<string, Step>;
  config?: Record<string, unknown>;
  evalName?: string;
  labels?: Record<string, string>;
  /** Per case id, the input of the case. Default: the case id. */
  inputs?: Record<string, string>;
  /** Per case id, the tags of the case. */
  tags?: Record<string, readonly string[]>;
  /** Replace the recorded cases, including fields other than input. */
  rows?: {
    id: string;
    input: string;
    expected?: string;
    tags?: string[];
    metadata?: Record<string, string>;
    skip?: string;
    xfail?: string;
  }[];
  /** The requested number of trials per case. */
  trials?: number;
  /** Stops the run after its first trial (`stoppedBy: 'tokenBudget'`). Each trial uses 15 tokens. */
  stopEarly?: boolean;
  /** Record one retryable error before the first case passes. */
  errorBeforePass?: boolean;
  /** Writes the file without its `RunCompleted` line, as a run that crashed leaves it. */
  incomplete?: boolean;
  /** Simulates an older writer that did not record case input hashes. */
  omitInputHash?: boolean;
}

const exact: Scorer<string, string, string> = {
  name: 'exact',
  version: '1',
  score: ({ output, evalCase }) => {
    const pass = output === evalCase.expected;
    return { value: pass ? 1 : 0, pass };
  },
};

/** The run of the recording, read back through `readHistory`. */
export type Recorder = (recording: Recording) => Promise<HistoryRun>;

/** Runs `use` with a recorder that writes into a fresh folder, and removes the folder after. */
export async function withRecorder(use: (record: Recorder) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'trialkit-studio-compare-'));
  vi.useFakeTimers({ toFake: ['Date'] });
  const clock = vi
    .spyOn(performance, 'now')
    .mockImplementation(() => Date.now() - performance.timeOrigin);
  try {
    await use(async (recording) => {
      const runId = await record(dir, recording);
      const { runs } = await readHistory([dir]);
      const run = runs.find((candidate) => candidate.runId === runId);
      if (run === undefined) throw new Error(`run ${runId} is not in the history`);
      return run;
    });
  } finally {
    clock.mockRestore();
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true });
  }
}

async function record(dir: string, recording: Recording): Promise<string> {
  const { time, script, config, evalName, inputs, tags, trials, stopEarly, incomplete } = recording;
  vi.setSystemTime(new Date(time));
  let recordedError = false;
  const result = await runEval(
    {
      name: evalName ?? 'triage',
      dataset: {
        id: 'tickets',
        cases:
          recording.rows ??
          Object.keys(script).map((id) => ({
            id,
            input: inputs?.[id] ?? id,
            expected: 'right',
            ...(tags?.[id] && { tags: tags[id] }),
          })),
      },
      scorers: [exact],
      trials: trials ?? 1,
      errorRetries: recording.errorBeforePass ? 1 : 0,
      async task(_input, ctx) {
        ctx.addUsage({ inputTokens: 10, outputTokens: 5 });
        const step = script[ctx.caseId];
        if (step === 'error' || (recording.errorBeforePass && !recordedError)) {
          recordedError = true;
          throw Object.assign(new Error(`scripted error in ${ctx.caseId}`), { status: 503 });
        }
        return step === 'pass' ? 'right' : 'wrong';
      },
    },
    {
      reporters: [jsonlFile({ dir })],
      ...(recording.labels !== undefined && { labels: recording.labels }),
      ...(config !== undefined && { config }),
      ...(stopEarly && { tokenBudget: 15 }),
    },
  );
  if (incomplete || recording.omitInputHash) await editRecording(dir, result.runId, recording);
  return result.runId;
}

async function editRecording(dir: string, runId: string, recording: Recording): Promise<void> {
  const name = (await readdir(dir)).find((file) => file.includes(runId));
  if (name === undefined) throw new Error(`no file for run ${runId}`);
  const path = join(dir, name);
  const lines = (await readFile(path, 'utf8')).split('\n').filter((line) => line !== '');
  const rewritten = lines.flatMap((line) => {
    const event = JSON.parse(line) as Record<string, unknown>;
    if (recording.incomplete && event['type'] === 'RunCompleted') return [];
    if (recording.omitInputHash && event['type'] === 'CaseCompleted') delete event['inputHash'];
    return [JSON.stringify(event)];
  });
  await writeFile(path, `${rewritten.join('\n')}\n`);
}
