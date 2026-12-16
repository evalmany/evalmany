// The ICSI Meeting Corpus with its MRDA dialogue acts (Janin et al.; Shriberg et al.): 75 meetings
// with one close-talking channel for each speaker, and people tagged every utterance with a
// dialogue act and its times. This converter makes the `turn-taking-naturalness` fixture of the
// audio sets ("Audio sets" in spec/calibration.md). A case is one overlap of two speakers, cut from
// their two channels: the speaker who holds the floor plays the assistant and the speaker who
// starts to talk plays the caller. The label says whether the people tagged the overlap as an
// interruption or as a backchannel. It measures agreement with those tags and nothing about how
// natural the turn-taking of a call is.
//
// Run: node examples/metric-recipes/real/icsi-mrda.ts [--cache DIR] [--check] [--rewrite-manifest]
import type { Split } from '../recipes.ts';
import type { AudioCase, Clip } from './shared/audio.ts';
import { runConverter } from './shared/cli.ts';
import type { Converter, FixtureSpec } from './shared/converter.ts';
import { type Dataset, provenance } from './shared/dataset.ts';
import { inParallel } from './shared/pool.ts';
import { SEED } from './shared/selection.ts';
import { openZip, type Zip } from './shared/zip.ts';
import { NO_STRATUM } from './strata.ts';
import { type Stratified, selectBalanced } from './support.ts';

const RELEASE = 'icsi-release-1.0';
const RECIPE = 'turn-taking-naturalness';
const MAPPING = 'icsi-mrda-overlap@1';
/** The cases of each label in each split. The meetings that supply them set the audio to download. */
const PER_LABEL: Readonly<Record<Split, number>> = { development: 20, holdout: 60 };
/**
 * The overlaps of one meeting and label in a split. The cap is below the development count of each
 * label, so that development never rests on one meeting.
 */
const CAP_PER_MEETING_AND_LABEL = 15;
/** Large audio files read at the same time. */
const DOWNLOADS_AT_ONCE = 3;

/** The speaker that holds the floor has talked at least this long when the other one starts. */
export const FLOOR_MS = 300;
/** An interrupting act lasts at least this long; a shorter act is a backchannel by its length. */
export const INTERRUPTER_MS = 1000;
/** The speaker that holds the floor goes on at least this long after a backchannel starts. */
export const CONTINUES_MS = 500;
/** The window of a case: from before the first overlapping speech to after it. */
export const BEFORE_MS = 5000;
export const AFTER_MS = 2000;

export const ICSI: Dataset = {
  id: 'icsi-mrda',
  name: 'ICSI Meeting Corpus with MRDA dialogue acts',
  host: 'web',
  repo: 'groups.inf.ed.ac.uk',
  revision: RELEASE,
  license: 'CC-BY-4.0',
  licenseUrl: 'https://groups.inf.ed.ac.uk/ami/icsi/license.shtml',
  attribution:
    'Adam Janin et al., The ICSI Meeting Corpus (2003), International Computer Science Institute, and Elizabeth Shriberg et al., The ICSI Meeting Recorder Dialog Act (MRDA) Corpus (2004); the signals and annotations are released by the University of Edinburgh under CC BY 4.0, unchanged',
};

const RUBRIC =
  'A case is one overlap of two speakers of a meeting. It passes when the overlapping speaker only gives a backchannel while the first speaker goes on, and fails when the first speaker was interrupted: the people tagged the interrupted act with the interruption mark %-. The assistant is the speaker with the floor and the caller is the speaker who starts to talk.';

/** SHA-256 of the annotation archive of the release. The audio files are pinned by the manifest. */
export const ICSI_FILES = {
  annotations: {
    path: 'ami/ICSICorpusAnnotations/ICSI_core_NXT.zip',
    sha256: 'cf4860245b9ca9c9ed11a66e5a74cfea2a99a686a52f7580aa0a6bc2225895a9',
  },
} as const;

/** A dialogue act of the annotations, with its times in milliseconds from the start of the meeting. */
export interface Act {
  /** The `nite:id`, such as `Bmr001.A.dialogueact5`. */
  readonly id: string;
  readonly meeting: string;
  /** The speaker of the file: `A`, `B`, ... */
  readonly speaker: string;
  /** The hexadecimal digit of the channel: `0` for `chan0.sph`. */
  readonly channel: string;
  readonly start: number;
  readonly end: number;
  /** The full tag, such as `s.%-` or `b`. */
  readonly type: string;
}

const attributeOf = (tag: string, name: string): string | undefined =>
  new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];

const ACT_TAG = /<dialogueact\s[^>]*>/g;
const ACT_FILE = /^ICSI\/DialogueActs\/(\w+)\.(\w+)\.dialogue-acts\.xml$/;

function milliseconds(value: string | undefined, where: string): number {
  const seconds = Number(value);
  if (value === undefined || value === '' || !Number.isFinite(seconds) || seconds < 0) {
    throw new TypeError(`${where} has the time ${JSON.stringify(value)}, not a number of seconds`);
  }
  return Math.round(seconds * 1000);
}

/**
 * The acts of one file of dialogue acts. An act that has no `type` (one act) or is on a channel that
 * no signal file has (`2c0`, 23 acts) is counted and left out.
 */
export function parseActs(
  xml: string,
  meeting: string,
  speaker: string,
): { acts: Act[]; unusable: number } {
  const acts: Act[] = [];
  let unusable = 0;
  for (const [tag] of xml.matchAll(ACT_TAG)) {
    const id = attributeOf(tag, 'nite:id');
    const where = `icsi-mrda: ${meeting}.${speaker} act ${id}`;
    if (id === undefined) throw new TypeError(`${where} has no id`);
    const start = milliseconds(attributeOf(tag, 'starttime'), `${where} starttime`);
    const end = milliseconds(attributeOf(tag, 'endtime'), `${where} endtime`);
    if (end < start) throw new TypeError(`${where} ends before it starts`);
    const type = attributeOf(tag, 'type');
    const channel = /^c([0-9A-Fa-f])$/.exec(attributeOf(tag, 'channel') ?? '')?.[1];
    if (type === undefined || channel === undefined) {
      unusable += 1;
      continue;
    }
    acts.push({ id, meeting, speaker, channel: channel.toUpperCase(), start, end, type });
  }
  return { acts, unusable };
}

/** The tag has a disruption mark: indecipherable `%`, interrupted `%-` or abandoned `%--`. */
const isDisrupted = (type: string) => type.includes('%');
/** MRDA mark `%-` ends the tag (`s.%-`, `fg|%-`): the act was cut off because another speaker took over. */
const isInterrupted = (type: string) => /(?:^|[.|])%-$/.test(type);
/** A pure backchannel ("uh-huh"): the general tag `b` and no specific tag. */
const isBackchannel = (type: string) => type === 'b';
/** Not a backchannel, nonspeech (`x`), nonlabeled (`z`) or indecipherable (`%`) act. */
const isContentAct = (type: string) => !/^(?:b|x|z|%)(?:$|[\^.|:])/.test(type);

/** One overlap of two speakers, as the people tagged it. */
export interface Overlap {
  readonly meeting: string;
  /** The act of the speaker who holds the floor. */
  readonly overlapped: Act;
  /** The act of the speaker who starts to talk inside it. */
  readonly overlapping: Act;
  readonly interruption: boolean;
}

/** Another speaker starts to talk inside the overlapped act, `FLOOR_MS` after it began. */
const cutsIn = (overlapped: Act, overlapping: Act) =>
  overlapping.speaker !== overlapped.speaker && overlapping.start >= overlapped.start + FLOOR_MS;

/** The overlapping act that the label needs: a content act that lasts, or a backchannel. */
const fitsLabel = (overlapped: Act, overlapping: Act, interruption: boolean) =>
  interruption
    ? isContentAct(overlapping.type) && overlapping.end - overlapping.start >= INTERRUPTER_MS
    : isBackchannel(overlapping.type) && overlapped.end - overlapping.start >= CONTINUES_MS;

/** The first of the later acts that starts inside the overlapped act and fits the label. */
function overlappingOf(
  overlapped: Act,
  later: readonly Act[],
  interruption: boolean,
): Act | undefined {
  for (const overlapping of later) {
    if (overlapping.start >= overlapped.end) return undefined;
    if (cutsIn(overlapped, overlapping) && fitsLabel(overlapped, overlapping, interruption)) {
      return overlapping;
    }
  }
  return undefined;
}

/**
 * The overlaps of one meeting, one for each overlapped act, in the order of the acts. The
 * overlapped act has no `b`, `x`, `z` or `%` general tag and began `FLOOR_MS` before the other
 * speaker starts. An interruption has the tag `%-` on the overlapped act and, for the overlapping
 * act, a content act of at least `INTERRUPTER_MS`. A backchannel has the pure `b` act on the
 * overlapping side, and an overlapped act that is no disruption and goes on for `CONTINUES_MS`.
 */
export function overlapsOf(acts: readonly Act[]): Overlap[] {
  const sorted = [...acts].sort(
    (a, b) => a.start - b.start || a.end - b.end || (a.id < b.id ? -1 : 1),
  );
  const found: Overlap[] = [];
  for (const [at, overlapped] of sorted.entries()) {
    const interruption = isInterrupted(overlapped.type);
    if (!isContentAct(overlapped.type) || (isDisrupted(overlapped.type) && !interruption)) continue;
    const overlapping = overlappingOf(overlapped, sorted.slice(at + 1), interruption);
    if (overlapping !== undefined) {
      found.push({ meeting: overlapped.meeting, overlapped, overlapping, interruption });
    }
  }
  return found;
}

/** The part of a channel that a case uses: its overlap onset in the middle of the window. */
export function windowOf(overlap: Overlap): { startMs: number; endMs: number } {
  const onset = overlap.overlapping.start;
  return { startMs: Math.max(0, onset - BEFORE_MS), endMs: onset + AFTER_MS };
}

/** The file of a channel of a meeting below the revision of the source. */
export const channelPath = (meeting: string, channel: string) =>
  `ami/ICSIsignals/SPH/${meeting}/chan${channel}.sph`;

/** The overlaps of each split. A group is a meeting and never spans the splits. */
export function selectOverlaps(
  overlaps: readonly Overlap[],
  perLabel: Readonly<Record<Split, number>> = PER_LABEL,
): Record<Split, Stratified<Overlap>[]> {
  const candidates: Stratified<Overlap>[] = overlaps.map((overlap) => ({
    id: overlap.overlapped.id,
    group: overlap.meeting,
    label: !overlap.interruption,
    stratum: NO_STRATUM,
    value: overlap,
  }));
  const counts = (split: Split) => ({ true: perLabel[split], false: perLabel[split] });
  return selectBalanced({ dataset: ICSI.id, recipe: RECIPE, seed: SEED }, candidates, {
    perLabel: { development: counts('development'), holdout: counts('holdout') },
    capPerGroupAndLabel: CAP_PER_MEETING_AND_LABEL,
  });
}

export function icsiCase(
  overlap: Overlap,
  split: Split,
  files: ReadonlyMap<string, string>,
): AudioCase {
  const { meeting, overlapped, overlapping, interruption } = overlap;
  const { startMs, endMs } = windowOf(overlap);
  const clip = (act: Act): Clip => {
    const path = channelPath(meeting, act.channel);
    const sha256 = files.get(path);
    if (sha256 === undefined) throw new TypeError(`icsi-mrda: no SHA-256 for ${path}`);
    return { path, sha256, startMs, endMs };
  };
  return {
    evalCase: {
      id: `icsi-mrda-${overlapped.id}`,
      input: { meeting, overlapped: overlapped.id, overlapping: overlapping.id },
      metadata: provenance(ICSI, {
        group: meeting,
        mapping: MAPPING,
        onsetMs: overlapping.start,
        overlappedTag: overlapped.type,
        overlappingTag: overlapping.type,
      }),
    },
    output: { clips: { assistant: clip(overlapped), caller: clip(overlapping) } },
    label: !interruption,
    rationale: interruption
      ? `The overlapped act is tagged ${overlapped.type}, which marks an interruption, and the other speaker starts a ${overlapping.type} act inside it.`
      : `The overlapping act is a backchannel (b), and the overlapped act (${overlapped.type}) is no disruption and goes on.`,
    split,
  };
}

export function icsiFixture(
  picked: Record<Split, readonly Stratified<Overlap>[]>,
  files: ReadonlyMap<string, string>,
  pool: { acts: number; unusable: number; meetings: number; overlaps: readonly Overlap[] },
  perLabel: Readonly<Record<Split, number>> = PER_LABEL,
): FixtureSpec<AudioCase> {
  const meetingsOf = (split: Split) => [...new Set(picked[split].map(({ group }) => group))].sort();
  return {
    recipe: RECIPE,
    rubric: RUBRIC,
    mapping: MAPPING,
    rules: {
      source:
        'the dialogue acts of ICSI_core_NXT.zip: the DialogueActs files of each speaker of each meeting, with their times in seconds',
      label:
        'interruption (fail): the overlapped act ends in the MRDA mark %- ; backchannel (pass): the overlapping act is the pure tag b and the overlapped act has no % mark (indecipherable %, interrupted %-, abandoned %--)',
      overlap: {
        floor: `the overlapping act starts at least ${FLOOR_MS} ms after the overlapped act and before it ends`,
        interruption: `the overlapping act has a content tag (not b, x, z or %) and lasts at least ${INTERRUPTER_MS} ms`,
        backchannel: `the overlapped act goes on at least ${CONTINUES_MS} ms after the backchannel starts`,
        first: 'the first overlapping act that fits, for each overlapped act',
      },
      window: `${BEFORE_MS} ms before the onset of the overlapping act to ${AFTER_MS} ms after it, on both channels; the onset is the start of the overlapping act`,
      roles:
        'the speaker of the overlapped act is the assistant, and the speaker of the overlapping act is the caller',
      clips:
        'the channel file chan<hex digit>.sph of each speaker (the digit is 0-9 or A-F; shorten-coded SPHERE, 16 kHz), cut to the window by the run',
      meetings: pool.meetings,
      acts: pool.acts,
      dropped: { unusableActs: pool.unusable },
      eligible: {
        pass: pool.overlaps.filter(({ interruption }) => !interruption).length,
        fail: pool.overlaps.filter(({ interruption }) => interruption).length,
      },
      group: 'the meeting',
      cap: `at most ${CAP_PER_MEETING_AND_LABEL} overlaps of one meeting and label in a split`,
      strata: 'none',
      perLabel,
      selectedMeetings: { development: meetingsOf('development'), holdout: meetingsOf('holdout') },
      limits: {
        status:
          'indicative: the numbers measure agreement with tagged interruptions and backchannels, not whether turn-taking is natural',
        tags: 'the MRDA paper gives kappa 0.80 for six classes of tags that include disruptions and backchannels, and no agreement for the %- tag alone',
        meeting:
          'a meeting has several speakers and their channels hear each other; a call has two',
      },
    },
    cases: (['development', 'holdout'] as const).flatMap((split) =>
      picked[split].map(({ value }) => icsiCase(value, split, files)),
    ),
  };
}

/** The acts of every file of dialogue acts in the annotation archive, and how many it left out. */
export function readActs(zip: Zip): { acts: Act[]; unusable: number } {
  const acts: Act[] = [];
  let unusable = 0;
  for (const name of zip.names) {
    const found = ACT_FILE.exec(name);
    if (found === null) continue;
    const [, meeting, speaker] = found as unknown as [string, string, string];
    const read = parseActs(zip.read(name).toString('latin1'), meeting, speaker);
    acts.push(...read.acts);
    unusable += read.unusable;
  }
  return { acts, unusable };
}

/** The converter of the annotation archive `annotations`: the pinned one unless a test names another. */
export function icsiMrdaConverterFor(
  annotations: { readonly path: string; readonly sha256: string } = ICSI_FILES.annotations,
  perLabel: Readonly<Record<Split, number>> = PER_LABEL,
): Converter<AudioCase> {
  return {
    name: ICSI.id,
    datasets: [ICSI],
    async build(context): Promise<FixtureSpec<AudioCase>[]> {
      const { path, sha256 } = annotations;
      const { acts, unusable } = readActs(
        await openZip((await context.download(ICSI, path, sha256)).file),
      );
      const byMeeting = Map.groupBy(acts, ({ meeting }) => meeting);
      const overlaps = [...byMeeting.values()].flatMap((list) => overlapsOf(list));
      const picked = selectOverlaps(overlaps, perLabel);
      const wanted = new Set(
        [...picked.development, ...picked.holdout].flatMap(({ value }) => [
          channelPath(value.meeting, value.overlapped.channel),
          channelPath(value.meeting, value.overlapping.channel),
        ]),
      );
      const files = new Map(
        await inParallel([...wanted].sort(), DOWNLOADS_AT_ONCE, async (file) => {
          // The site has no revision to pin the audio by: the manifest records the SHA-256.
          return [file, (await context.download(ICSI, file)).sha256] as const;
        }),
      );
      const pool = { acts: acts.length, unusable, meetings: byMeeting.size, overlaps };
      return [icsiFixture(picked, files, pool, perLabel)];
    },
  };
}

export const icsiMrdaConverter: Converter<AudioCase> = icsiMrdaConverterFor();

if (import.meta.main) await runConverter(icsiMrdaConverter, process.argv.slice(2));
