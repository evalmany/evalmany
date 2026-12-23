// Wires the eval to its models. The Vitest file, the calibration and the scripts all use it.
//
// `TRIALKIT_CASSETTES` decides how the model calls go out:
//   unset    live: real requests, real fees
//   record   live, and every response is also written to a cassette in `evals/cassettes/`
//   replay   no network and no key: the cassette answers (a replayed run is labeled `replay:<model>`)
// `TRIALKIT_OFFLINE=1` is replay even when `TRIALKIT_CASSETTES` says record. `scripts/run-offline.mjs` sets it.
//
// `TRIAGE_JUDGE_MODEL` picks the judge model (default: `DEFAULT_JUDGE`).
import { fileURLToPath } from 'node:url';
import type { ModelClient } from '@trialkit/core';
import { openaiModel } from '@trialkit/judge/openai';
import { type Cassette, recordingFetch, replayFetch } from '@trialkit/replay';
import { readCassette, writeCassette } from '@trialkit/replay/node';
import { type Fetch, type ModelTarget, modelFromEnv } from '../src/model.ts';

/**
 * The judge model. It runs on the same server and with the same key as the app's models, and it
 * answers in the JSON schema of the judge template.
 */
export const DEFAULT_JUDGE = 'openrouter:anthropic/claude-haiku-5.5';

export type CassetteMode = 'record' | 'replay';

export function cassetteMode(env: NodeJS.ProcessEnv = process.env): CassetteMode | undefined {
  if (env['TRIALKIT_OFFLINE'] === '1') return 'replay';
  const { TRIALKIT_CASSETTES: mode } = env;
  if (!mode) return undefined;
  if (mode !== 'record' && mode !== 'replay') {
    throw new Error(`TRIALKIT_CASSETTES is "${mode}": use "record" or "replay", or leave it unset`);
  }
  return mode;
}

/** A replay needs no key and no server. The provider variables get placeholders; the real ones are not read. */
const REPLAY_ENV: NodeJS.ProcessEnv = {
  OPENAI_API_KEY: 'replay',
  OPENAI_BASE_URL: 'https://replay.invalid/v1',
  OPENROUTER_API_KEY: 'replay',
  DATABRICKS_HOST: 'https://replay.invalid',
  DATABRICKS_TOKEN: 'replay',
};

/** How the model calls of one cassette go out. */
interface Wiring {
  env: NodeJS.ProcessEnv;
  /** Undefined for a live run. Models that share a cassette must share this function. */
  fetch: Fetch | undefined;
  /** `replay:` for a replayed run, so its ids never look like those of a real run. */
  idPrefix: string;
  closeRecording?: (() => Promise<void>) | undefined;
}

/** Start empty only for a missing file. A malformed recording fails before a paid call. */
function loadCassette(path: string): Cassette {
  try {
    return readCassette(path);
  } catch (error) {
    const cause = error instanceof Error ? error.cause : undefined;
    if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

function wire(cassette: string, env: NodeJS.ProcessEnv): Wiring {
  const mode = cassetteMode(env);
  const path = fileURLToPath(new URL(`./cassettes/${cassette}.json`, import.meta.url));
  if (mode === 'record') {
    const recorded = loadCassette(path);
    const record = recordingFetch(fetch, recorded, { save: () => writeCassette(path, recorded) });
    return {
      env,
      fetch: record,
      idPrefix: '',
      closeRecording: record.close,
    };
  }
  if (mode === 'replay') {
    return {
      env: REPLAY_ENV,
      fetch: replayFetch(loadCassette(path), {
        hint: `${path.replaceAll('\\', '/')}: run \`pnpm record\` to refresh (every call can cost money).`,
      }),
      idPrefix: 'replay:',
    };
  }
  return { env, fetch: undefined, idPrefix: '' };
}

function connect(spec: string, { env, fetch, idPrefix }: Wiring): ModelTarget {
  const target = modelFromEnv(spec, env, { fetch });
  return { ...target, id: `${idPrefix}${target.id}` };
}

/** The judge model: `TRIAGE_JUDGE_MODEL`, else `DEFAULT_JUDGE`. */
function judgeSpec({ TRIAGE_JUDGE_MODEL }: NodeJS.ProcessEnv): string {
  return TRIAGE_JUDGE_MODEL || DEFAULT_JUDGE;
}

/** The judge calls the same kind of server as the app: `openaiModel` wraps the OpenAI-compatible client. */
function judgeModel(spec: string, wiring: Wiring): ModelClient {
  const { client, model, id } = connect(spec, wiring);
  return openaiModel({ client, model, id });
}

export interface EvalSetup {
  /** The model under test. */
  target: ModelTarget;
  /** The model that judges the summaries. */
  judge: ModelClient;
  closeRecording: (() => Promise<void>) | undefined;
}

/**
 * The model under test and the judge for one model spec. Both send their calls through the same
 * cassette, `evals/cassettes/<spec>.json`, because a recording writes the whole file.
 */
export function evalSetup(spec: string, env: NodeJS.ProcessEnv = process.env): EvalSetup {
  const wiring = wire(spec.replace(/[^\w.-]+/g, '-'), env);
  return {
    target: connect(spec, wiring),
    judge: judgeModel(judgeSpec(env), wiring),
    closeRecording: wiring.closeRecording,
  };
}

/** The judge for the calibration. Its calls have their own cassette, `evals/cassettes/calibration.json`. */
export function calibrationJudge(env: NodeJS.ProcessEnv = process.env) {
  const wiring = wire('calibration', env);
  return { model: judgeModel(judgeSpec(env), wiring), closeRecording: wiring.closeRecording };
}

/**
 * The judge for a run against a service that this process does not start (`TRIAGE_URL`). It makes
 * live calls and has no cassette: the model calls of that service cannot be replayed from here.
 */
export function liveJudge(env: NodeJS.ProcessEnv = process.env): ModelClient {
  if (env['TRIALKIT_OFFLINE'] === '1') {
    throw new Error(
      'TRIALKIT_OFFLINE=1: scripts/run-offline.mjs does not allow a live model call. Replay this example, or run it directly to call the models.',
    );
  }
  return judgeModel(judgeSpec(env), {
    env,
    fetch: undefined,
    idPrefix: '',
  });
}
