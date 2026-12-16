// HarperValleyBank (Wu et al.): 1,446 simulated bank calls with a recording of each side, human
// transcripts and a rating of how well the agent could be understood. This converter makes the
// `speech-intelligibility` fixture of the audio sets ("Audio sets" in spec/calibration.md): the case
// is the agent channel of one call, its reference is what the agent said, and its label is the
// rating. The release keeps no call rated below 3, so the fail class is the lowest rating that it
// has, not unintelligible speech.
//
// A call stays only when the reference is certain: every agent segment sits on the agent channel,
// and none holds a word that the transcriptionists could not write (`<unk>`, `[unintelligible]`).
// A reference with gaps would raise the word error rate of a call for the reason that lowered its
// rating, and the number would then measure the people twice.
//
// Run: node examples/metric-recipes/real/harper-valley.ts [--cache DIR] [--check] [--rewrite-manifest]
import { readFile } from 'node:fs/promises';
import { describeValue, errorMessage } from '@trialkit/core/util';
import type { Split } from '../recipes.ts';
import type { AudioCase, Clip } from './shared/audio.ts';
import { runConverter } from './shared/cli.ts';
import type { Converter, FixtureSpec } from './shared/converter.ts';
import { type Dataset, provenance } from './shared/dataset.ts';
import { digestOf } from './shared/hash.ts';
import { inParallel } from './shared/pool.ts';
import { SEED } from './shared/selection.ts';
import { NO_STRATUM } from './strata.ts';
import { numberAt, recordOf, type Stratified, selectBalanced, stringAt } from './support.ts';

const REVISION = '0bd721e877c4a85d8c13ff837e68661ea6200a98';
const RECIPE = 'speech-intelligibility';
const MAPPING = 'harper-valley-intelligibility@1';
/** Files read at the same time: the files are small and GitHub serves them quickly. */
const READS_AT_ONCE = 12;
/** The calls of the agent: the same agent speaks in many calls and a rater hears a voice again. */
const CAP_PER_AGENT_AND_LABEL = 10;
/** The cases of each label in each split. The fail calls that remain limit them (see the manifest). */
const PER_LABEL: Readonly<Record<Split, number>> = { development: 30, holdout: 80 };
/**
 * The digest (`digestOf`) of the JSON files that the converter reads: the metadata of each call and
 * the transcript of each call not rated 4. The revision pins the recordings, and the manifest has
 * their SHA-256.
 */
const JSON_SHA256 = '967c59b16b5119081b103d9c01b2432596557c6812bf40d8ace06c3a886f527e';

export const HARPER_VALLEY: Dataset = {
  id: 'harper-valley',
  name: 'HarperValleyBank',
  host: 'github',
  repo: 'cricketclub/gridspace-stanford-harper-valley',
  revision: REVISION,
  license: 'CC-BY-4.0',
  licenseUrl: `https://github.com/cricketclub/gridspace-stanford-harper-valley/blob/${REVISION}/LICENSE`,
  attribution:
    'Mike Wu, Jonathan Nafziger, Anthony Scodary and Andrew Maas, HarperValleyBank: A Domain-Specific Spoken Dialog Corpus (2020), Gridspace and Stanford University, CC BY 4.0; the recordings, the human transcripts and the ratings are unchanged',
};

const RUBRIC =
  'A call passes when the transcriptionists rated how well the agent could be understood 5, the best rating that the release keeps, and fails at 3, the lowest. A rating of 4 is left out. The recording is the whole agent channel of the call, and the reference is what the agent said, from the human transcripts.';

/** The ids of the calls at the pinned revision: the names of the files in `data/metadata/`. */
export const CALL_IDS: readonly string[] = (
  await readFile(new URL('./harper-valley-calls.txt', import.meta.url), 'utf8')
)
  .split('\n')
  .filter((line) => line !== '');

/** A call that the converter may select: the label is the rating, the reference is what the agent said. */
export interface Call {
  readonly sid: string;
  readonly agent: number;
  readonly session: string;
  readonly task: string;
  readonly rating: 5 | 3;
  readonly reference: string;
  readonly words: number;
}

/** The ratings of the release that a call can have. */
type Rating = 3 | 4 | 5;

interface Meta {
  readonly sid: string;
  readonly agent: number;
  readonly session: string;
  readonly task: string;
  readonly rating: Rating;
}

interface Segment {
  readonly index: number;
  readonly role: string;
  readonly channel: number;
  readonly text: string;
}

/** Why a call is not a candidate. Each call counts once, at the first reason in this order. */
export type DropReason = 'rating' | 'channel' | 'unknown' | 'empty';
export type Dropped = Record<DropReason, number>;

function json(text: string, where: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new SyntaxError(`${where} is no JSON: ${errorMessage(error)}`, { cause: error });
  }
}

/** The fields of a metadata file that the converter reads. */
export function parseMeta(text: string, sid: string): Meta {
  const where = `harper-valley: data/metadata/${sid}.json`;
  const row = recordOf(json(text, where), where);
  if (stringAt(row, 'sid', where) !== sid) {
    throw new TypeError(`${where} has the sid ${describeValue(row['sid'])}, not ${sid}`);
  }
  const rating = numberAt(
    recordOf(row['labels'], `${where}.labels`),
    'agent_mos',
    `${where}.labels`,
  );
  if (rating !== 3 && rating !== 4 && rating !== 5) {
    throw new TypeError(
      `${where}.labels.agent_mos must be 3, 4 or 5, got ${describeValue(rating)}`,
    );
  }
  const tasks: unknown = row['tasks'];
  const [first] = Array.isArray(tasks) ? tasks : [];
  return {
    sid,
    agent: numberAt(recordOf(row['agent'], `${where}.agent`), 'speaker_id', `${where}.agent`),
    session: stringAt(row, 'session', where),
    task: stringAt(recordOf(first, `${where}.tasks[0]`), 'task_type', `${where}.tasks[0]`),
    rating,
  };
}

/** The segments of a transcript file, in the order of their `index`. */
export function parseSegments(text: string, sid: string): Segment[] {
  const where = `harper-valley: data/transcript/${sid}.json`;
  const rows = json(text, where);
  if (!Array.isArray(rows)) throw new TypeError(`${where} must be an array`);
  const segments = rows.map((value: unknown, at) => {
    const here = `${where}[${at}]`;
    const row = recordOf(value, here);
    const written = row['human_transcript'];
    if (typeof written !== 'string') {
      throw new TypeError(
        `${here}.human_transcript must be a string, got ${describeValue(written)}`,
      );
    }
    return {
      index: numberAt(row, 'index', here),
      role: stringAt(row, 'speaker_role', here),
      channel: numberAt(row, 'channel_index', here),
      text: written,
    };
  });
  return segments.sort((a, b) => a.index - b.index);
}

/** What the agent said: the agent segments in order, without tags of sounds and word fragments. */
export function referenceOf(segments: readonly Segment[]): string {
  return segments
    .filter(({ role }) => role === 'agent')
    .map(({ text }) => text.replace(/\[[^\]]*\]/g, ' '))
    .join(' ')
    .split(/\s+/)
    .filter((word) => word !== '' && !word.endsWith('~'))
    .join(' ');
}

/** The first reason that the transcript of a rated call gives to leave it out, if it does. */
export function dropReason(
  segments: readonly Segment[],
): Exclude<DropReason, 'rating'> | undefined {
  // The README puts the caller on channel 1 and the agent on channel 2. A segment that says
  // otherwise may sit in the other recording, so the reference of the agent file is not known.
  if (segments.some(({ role, channel }) => (role === 'agent') !== (channel === 2)))
    return 'channel';
  const unknown = /<unk>|\[unintelligible\]/;
  if (segments.some(({ role, text }) => role === 'agent' && unknown.test(text))) return 'unknown';
  return referenceOf(segments) === '' ? 'empty' : undefined;
}

/** The candidates of a set of calls, and how many calls each reason left out. */
export function readCalls(
  metas: readonly Meta[],
  segmentsOf: (sid: string) => readonly Segment[],
): { calls: Call[]; dropped: Dropped } {
  const dropped: Dropped = { rating: 0, channel: 0, unknown: 0, empty: 0 };
  const calls: Call[] = [];
  for (const meta of metas) {
    if (meta.rating === 4) {
      dropped.rating += 1;
      continue;
    }
    const segments = segmentsOf(meta.sid);
    const reason = dropReason(segments);
    if (reason !== undefined) {
      dropped[reason] += 1;
      continue;
    }
    const reference = referenceOf(segments);
    calls.push({
      sid: meta.sid,
      agent: meta.agent,
      session: meta.session,
      task: meta.task,
      rating: meta.rating,
      reference,
      words: reference.split(' ').length,
    });
  }
  return { calls, dropped };
}

/** The calls of each split. A group is an agent and never spans the splits. */
export function selectCalls(
  calls: readonly Call[],
  perLabel: Readonly<Record<Split, number>> = PER_LABEL,
): Record<Split, Stratified<Call>[]> {
  const candidates: Stratified<Call>[] = calls.map((call) => ({
    id: call.sid,
    group: `agent-${call.agent}`,
    label: call.rating === 5,
    stratum: NO_STRATUM,
    value: call,
  }));
  const counts = (split: Split) => ({ true: perLabel[split], false: perLabel[split] });
  return selectBalanced({ dataset: HARPER_VALLEY.id, recipe: RECIPE, seed: SEED }, candidates, {
    perLabel: { development: counts('development'), holdout: counts('holdout') },
    capPerGroupAndLabel: CAP_PER_AGENT_AND_LABEL,
  });
}

export function harperValleyCase(call: Call, split: Split, agent: Clip): AudioCase {
  const pass = call.rating === 5;
  return {
    evalCase: {
      id: `harper-valley-${call.sid}`,
      input: { call: call.sid, task: call.task },
      expected: call.reference,
      metadata: provenance(HARPER_VALLEY, {
        group: `agent-${call.agent}`,
        mapping: MAPPING,
        session: call.session,
        agentMos: call.rating,
        words: call.words,
      }),
    },
    output: { clips: { agent } },
    label: pass,
    rationale: pass
      ? 'agent_mos 5: the best rating that the release keeps.'
      : 'agent_mos 3: the lowest rating that the release keeps.',
    split,
  };
}

/** The counts of a list, by the text that `key` gives each item. */
const tally = <T>(items: readonly T[], key: (item: T) => string): Record<string, number> =>
  Object.fromEntries(
    [...new Set(items.map(key))]
      .sort()
      .map((name) => [name, items.filter((i) => key(i) === name).length]),
  );

export function harperValleyFixture(
  picked: Record<Split, readonly Stratified<Call>[]>,
  clips: ReadonlyMap<string, Clip>,
  pool: { population: number; calls: readonly Call[]; dropped: Dropped },
  perLabel: Readonly<Record<Split, number>> = PER_LABEL,
): FixtureSpec<AudioCase> {
  const label = (call: Call) => (call.rating === 5 ? 'pass' : 'fail');
  const bySession = (split: Split) =>
    tally(
      picked[split].map(({ value }) => value),
      (call) => `${label(call)} ${call.session}`,
    );
  return {
    recipe: RECIPE,
    rubric: RUBRIC,
    mapping: MAPPING,
    rules: {
      source: 'every call of the release: 1,446 calls, 58 agents, 3 sessions',
      label:
        'labels.agent_mos of the metadata: 5 is pass, 3 is fail, 4 is left out (the release has no lower rating)',
      recording:
        'the whole file data/audio/agent/<sid>.wav of the call: the agent channel at 8 kHz, mono, 16 bit',
      reference:
        'human_transcript of the segments with speaker_role agent, in index order, without [tag] words and word~ fragments',
      kept: 'every segment has its speaker_role on its own channel (caller 1, agent 2) and no agent segment holds <unk> or [unintelligible]',
      population: pool.population,
      dropped: pool.dropped,
      eligible: {
        pass: pool.calls.filter((c) => c.rating === 5).length,
        fail: pool.calls.filter((c) => c.rating === 3).length,
      },
      group: 'the speaker id of the agent',
      cap: `at most ${CAP_PER_AGENT_AND_LABEL} calls of one agent and label in a split`,
      strata: 'none: the sessions do not hold the same share of each label (selectedBySession)',
      perLabel,
      selectedBySession: { development: bySession('development'), holdout: bySession('holdout') },
      limits: {
        ratings:
          'the release drops every call rated below 3, so a fail is the lowest rating that remains',
        raters:
          'the number of raters of a call and the wording of the scale are not in the release',
      },
    },
    cases: (['development', 'holdout'] as const).flatMap((split) =>
      picked[split].map(({ value }) => {
        const clip = clips.get(value.sid);
        if (clip === undefined) throw new TypeError(`harper-valley: no recording for ${value.sid}`);
        return harperValleyCase(value, split, clip);
      }),
    ),
  };
}

/**
 * The converter of the calls `sids`, which are `CALL_IDS` unless a test names fewer, with the digest
 * `jsonSha256` of their JSON files.
 */
export function harperValleyConverterFor(
  sids: readonly string[],
  perLabel: Readonly<Record<Split, number>> = PER_LABEL,
  jsonSha256 = JSON_SHA256,
): Converter<AudioCase> {
  return {
    name: HARPER_VALLEY.id,
    datasets: [HARPER_VALLEY],
    async build(context): Promise<FixtureSpec<AudioCase>[]> {
      const jsonFiles: { path: string; sha256: string }[] = [];
      const text = async (path: string) => {
        const { file, sha256 } = await context.download(HARPER_VALLEY, path);
        jsonFiles.push({ path, sha256 });
        return readFile(file, 'utf8');
      };
      const metas = await inParallel(sids, READS_AT_ONCE, async (sid) =>
        parseMeta(await text(`data/metadata/${sid}.json`), sid),
      );
      const rated = metas.filter(({ rating }) => rating !== 4);
      const transcripts = new Map(
        await inParallel(rated, READS_AT_ONCE, async ({ sid }) => {
          return [sid, parseSegments(await text(`data/transcript/${sid}.json`), sid)] as const;
        }),
      );
      const found = digestOf(jsonFiles);
      if (found !== jsonSha256) {
        throw new Error(
          `harper-valley: the JSON files have the digest ${found}, not the pinned ${jsonSha256}`,
        );
      }
      const pool = readCalls(metas, (sid) => transcripts.get(sid) ?? []);
      const picked = selectCalls(pool.calls, perLabel);
      const clips = new Map(
        await inParallel(
          [...picked.development, ...picked.holdout],
          READS_AT_ONCE,
          async ({ value }) => {
            const path = `data/audio/agent/${value.sid}.wav`;
            // The revision pins the recording, and the manifest records its SHA-256.
            const { sha256 } = await context.download(HARPER_VALLEY, path);
            return [value.sid, { path, sha256 }] as const;
          },
        ),
      );
      return [harperValleyFixture(picked, clips, { population: sids.length, ...pool }, perLabel)];
    },
  };
}

export const harperValleyConverter: Converter<AudioCase> = harperValleyConverterFor(CALL_IDS);

if (import.meta.main) await runConverter(harperValleyConverter, process.argv.slice(2));
