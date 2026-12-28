import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type EvalCase,
  runEval,
  type Scorer,
  type SetCheck,
  type TrialPolicy,
} from '@evalmany/core';
import { jsonlFile } from '@evalmany/core/node';
import { vi } from 'vitest';
import { withTempDir } from './helpers.js';

type Step = 'pass' | 'fail' | 'error';

export interface Recording {
  time: string;
  labels: Record<string, string>;
  /** Per case, the outcome of each trial. */
  script: Record<string, readonly Step[]>;
  /** Per case id, the tags of the case. */
  tags?: Record<string, readonly string[]>;
  /** Per case id, the input of the case. Default: the case id. */
  inputs?: Record<string, string>;
  /** Default: `exact` and `closeness`. */
  scorers?: Scorer<string, string, string>[];
  evalName?: string;
  /** Default: 3 trials, majority, no early stop. */
  policy?: TrialPolicy;
  /** Set checks of the eval. Default: none. */
  checks?: readonly SetCheck[];
  /** Stops the run when its trials used this many tokens. Each trial of `record` uses 15. */
  tokenBudget?: number;
  /** The `config` option of the run. Default: none. */
  config?: Record<string, unknown>;
}

/** The run ids of the generated history. B3 is cut off in the middle of a line. */
export interface RunIds {
  a1: string;
  a2: string;
  a3: string;
  b1: string;
  b2: string;
  b3: string;
  c1: string;
  c2: string;
  other: string;
}

export const OTHER_EVAL = '<other & "eval">';

/** A terminal summary for a fixture that writes no case or set-check results. */
export const COMPLETED_SUMMARY = { cases: {}, checks: {}, ok: true, durationMs: 0 };

/** Derive fixture counts from the records that the file contains. */
export function completedSummary(events: readonly { type?: unknown; outcome?: unknown }[]) {
  const cases: Record<string, number> = Object.create(null);
  const checks: Record<string, number> = Object.create(null);
  for (const { type, outcome } of events) {
    if (typeof outcome !== 'string' || (type !== 'CaseCompleted' && type !== 'CheckCompleted'))
      continue;
    const counts = type === 'CaseCompleted' ? cases : checks;
    counts[outcome] = (counts[outcome] ?? 0) + 1;
  }
  return { ...COMPLETED_SUMMARY, cases, checks };
}

export const exact: Scorer<string, string, string> = {
  name: 'exact',
  version: '1',
  score: ({ output, evalCase }) => {
    const pass = output === evalCase.expected;
    return { value: pass ? 1 : 0, pass };
  },
};

const closeness: Scorer<string, string, string> = {
  name: 'closeness',
  version: '1',
  score: ({ output, evalCase }) => {
    const pass = output === evalCase.expected;
    return { value: pass ? 0.95 : 0.35, pass };
  },
};

/** Runs the scripted eval at the given time and writes its JSON Lines file to the directory. */
export async function record(dir: string, recording: Recording): Promise<string> {
  const {
    time,
    labels,
    script,
    tags,
    inputs,
    scorers,
    evalName,
    policy,
    checks,
    tokenBudget,
    config,
  } = recording;
  vi.setSystemTime(new Date(time));
  const cases: EvalCase<string, string>[] = Object.keys(script).map((id) => {
    const caseTags = tags?.[id];
    return {
      id,
      input: inputs?.[id] ?? id,
      expected: 'right',
      ...(caseTags && { tags: caseTags }),
    };
  });
  const result = await runEval(
    {
      name: evalName ?? 'classify',
      dataset: { id: 'tickets', cases },
      scorers: scorers ?? [exact, closeness],
      ...(policy ?? { trials: 3, verdict: 'majority', earlyStop: false }),
      ...(checks && { checks }),
      async task(_input, ctx) {
        ctx.addUsage({ inputTokens: 10, outputTokens: 5 });
        const step = script[ctx.caseId]?.[ctx.trial - 1] ?? 'error';
        if (step === 'error') {
          // An HTTP error reply: about infrastructure, so the trial ends in `error`.
          throw Object.assign(new Error(`scripted error in ${ctx.caseId}`), { status: 503 });
        }
        return step === 'pass' ? 'right' : 'wrong';
      },
    },
    {
      reporters: [jsonlFile({ dir })],
      labels,
      ...(config !== undefined && { config }),
      ...(tokenBudget !== undefined && { tokenBudget }),
    },
  );
  return result.runId;
}

const A = { model: 'model-a', prompt: 'p@1', commit: '0123456789abcdef0123' };
const B = { model: 'model-b', prompt: 'p@1' };
const C = { model: 'model-c', prompt: 'p@1' };

/**
 * Writes a history with real runs: model-a runs A1, A2 (prompt p@1) and A3 (prompt p@2, one more
 * case, so another dataset hash); model-b runs B1, B2 and B3, whose file is cut off after its first
 * case; model-c runs C1 and C2, which has another trial policy; one run of a second eval in a
 * nested directory, in a file that holds the run twice. It adds a copy of A1, an empty file, a file
 * with invalid lines, and a file that is not JSON Lines.
 */
export async function writeHistory(dir: string): Promise<RunIds> {
  vi.useFakeTimers({ toFake: ['Date'] });
  const clock = vi
    .spyOn(performance, 'now')
    .mockImplementation(() => Date.now() - performance.timeOrigin);
  try {
    const a1 = await record(dir, {
      time: '2026-10-01T10:00:00.000Z',
      labels: A,
      script: {
        a: ['pass', 'pass', 'pass'],
        b: ['pass', 'fail', 'pass'],
        c: ['fail', 'fail', 'fail'],
        d: ['pass', 'pass', 'pass'],
      },
    });
    const b1 = await record(dir, {
      time: '2026-10-01T11:00:00.000Z',
      labels: B,
      script: {
        a: ['pass', 'pass', 'pass'],
        b: ['pass', 'pass', 'pass'],
        c: ['pass', 'fail', 'fail'],
        d: ['pass', 'pass', 'pass'],
      },
    });
    const a2 = await record(dir, {
      time: '2026-10-02T10:00:00.000Z',
      labels: A,
      script: {
        a: ['pass', 'pass', 'pass'],
        b: ['fail', 'fail', 'pass'],
        c: ['fail', 'pass', 'fail'],
        d: ['error'],
      },
    });
    const b2 = await record(dir, {
      time: '2026-10-02T11:00:00.000Z',
      labels: B,
      script: {
        a: ['pass', 'pass', 'pass'],
        b: ['pass', 'pass', 'fail'],
        c: ['pass', 'pass', 'fail'],
        d: ['pass', 'pass', 'pass'],
      },
    });
    const a3 = await record(dir, {
      time: '2026-10-03T10:00:00.000Z',
      labels: { ...A, prompt: 'p@2' },
      script: {
        a: ['pass', 'pass', 'pass'],
        b: ['pass', 'pass', 'pass'],
        c: ['fail', 'fail', 'fail'],
        d: ['pass', 'pass', 'fail'],
        e: ['pass', 'pass', 'pass'],
      },
    });
    const other = await record(join(dir, 'nested', 'deeper'), {
      time: '2026-10-03T12:00:00.000Z',
      labels: { model: 'model-a' },
      script: { only: ['pass', 'pass', 'pass'] },
      evalName: OTHER_EVAL,
    });
    const b3 = await recordCutOff(
      dir,
      {
        time: '2026-10-04T11:00:00.000Z',
        labels: B,
        script: { a: ['pass', 'pass', 'pass'], b: ['pass', 'pass', 'pass'] },
      },
      { torn: true },
    );
    const c1 = await record(dir, {
      time: '2026-10-01T12:00:00.000Z',
      labels: C,
      script: { a: ['pass', 'pass', 'pass'] },
    });
    const c2 = await record(dir, {
      time: '2026-10-02T12:00:00.000Z',
      labels: C,
      script: { a: ['pass', 'pass', 'pass', 'pass', 'fail'] },
      policy: { trials: 5, verdict: { atLeast: 4 }, earlyStop: false },
    });

    // A file that holds its run twice, as after `cat run.jsonl run.jsonl`.
    const deeper = join(dir, 'nested', 'deeper');
    const otherFile = join(deeper, (await readdir(deeper))[0] ?? '');
    await writeFile(otherFile, (await readFile(otherFile, 'utf8')).repeat(2));
    await mkdir(join(dir, 'copies'));
    await copyFile(join(dir, `classify.${a1}.jsonl`), join(dir, 'copies', `classify.${a1}.jsonl`));
    await writeFile(join(dir, 'empty.jsonl'), '');
    await writeFile(
      join(dir, 'broken.jsonl'),
      [
        'not json',
        '{"schemaVersion":2,"runId":"future","time":"2026-10-01T00:00:00.000Z","type":"RunStarted"}',
        JSON.stringify({
          schemaVersion: 1,
          runId: 'orphan',
          time: '2026-10-01T00:00:00.000Z',
          type: 'RunCompleted',
          summary: COMPLETED_SUMMARY,
        }),
      ].join('\n'),
    );
    await writeFile(join(dir, 'notes.txt'), 'not a history file\n');
    return { a1, a2, a3, b1, b2, b3, c1, c2, other };
  } finally {
    clock.mockRestore();
    vi.useRealTimers();
  }
}

/** Records a run in another directory, then writes only its first case. */
export function recordCutOff(
  dir: string,
  recording: Recording,
  { torn = false } = {},
): Promise<string> {
  return withTempDir('evalmany-cli-scratch-', async (scratch) => {
    const runId = await record(scratch, recording);
    const name = `${recording.evalName ?? 'classify'}.${runId}.jsonl`;
    const lines = (await readFile(join(scratch, name), 'utf8')).split('\n');
    const firstCase = lines.findIndex((line) => line.includes('"type":"CaseCompleted"'));
    const kept = lines.slice(0, firstCase + 1);
    kept.push(torn ? (lines[firstCase + 1]?.slice(0, 25) ?? '') : '');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, name), kept.join('\n'));
    return runId;
  });
}
