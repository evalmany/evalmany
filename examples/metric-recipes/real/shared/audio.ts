// The fixtures of the audio sets ("Audio sets" in spec/calibration.md). A case names the recordings
// that a voice scorer reads and never holds them: the bytes stay in the cache of the converter, and
// the case has the path and the SHA-256 of each recording. `checkAudioFixture` is the check that
// these fixtures pass before a converter writes them, as `checkFixture` is for a text recipe.
import { describeValue, errorMessage, isPlainObject } from '@evalmany/core/util';
import type { LabeledOutput } from '@evalmany/judge';
import {
  checkGroups,
  checkProvenance,
  checkRealCounts,
  isReal,
  RECIPES,
  type Split,
} from '../../recipes.ts';
import { isRelativeFilePath } from './download.ts';

const HEX_64 = /^[0-9a-f]{64}$/;
/** The longest part of a recording that a case uses: a minute. */
const MAX_CLIP_MS = 60_000;

/** The scorer that an audio set calibrates, and what each of its cases holds. */
export interface AudioRecipe {
  /** The version of the fixture format: a change of the case shape makes a new file name. */
  readonly version: string;
  /** The names of the recordings of a case, in the order of its evidence. */
  readonly clips: readonly string[];
  /** True when the case has the intended text in `evalCase.expected`. */
  readonly reference: boolean;
}

/** The audio recipes by the name of their scorer in `@evalmany/scorers`. */
export const AUDIO_RECIPES: Readonly<Record<string, AudioRecipe>> = {
  'speech-intelligibility': { version: '1', clips: ['agent'], reference: true },
  'turn-taking-naturalness': { version: '1', clips: ['assistant', 'caller'], reference: false },
  'voice-consistency': { version: '1', clips: ['converted', 'reference'], reference: false },
};

/**
 * The audio recipe of an id, or undefined for a recipe of the text commands. An id names one kind
 * of recipe, so an id that is also the id of a text recipe is refused.
 */
export function audioRecipeOf(id: string): AudioRecipe | undefined {
  if (!Object.hasOwn(AUDIO_RECIPES, id)) return undefined;
  if (RECIPES.some((recipe) => recipe.id === id)) {
    throw new TypeError(
      `The recipe id ${describeValue(id)} names an audio recipe and a text recipe`,
    );
  }
  return AUDIO_RECIPES[id];
}

/**
 * A speech-in-noise stimulus that a run rebuilds from the clip and a noise recording ("ALLSSTAR" in
 * spec/calibration.md): the clip at `levelDb`, mixed with the noise at `snrDb`.
 */
export interface Mix {
  /** The noise recording: its path below the revision of its source, and its SHA-256. */
  readonly noise: { readonly path: string; readonly sha256: string };
  /** The level of the clip before the mix, in dB re 20 µPa as its RMS. */
  readonly levelDb: number;
  /** The signal-to-noise ratio in dB, or `null` for the clip without noise. */
  readonly snrDb: number | null;
  /** The SHA-256 of the WAV bytes that the rebuild makes. */
  readonly sha256: string;
}

/**
 * A recording of the dataset of its case, named and never held. `path` is the file below the
 * revision of the source. A source that keeps its recordings in an archive has the archive at
 * `path` and the recording at `member`.
 */
export interface Clip {
  readonly path: string;
  readonly member?: string;
  /** The SHA-256 of the member, or of the file when the clip has no member. */
  readonly sha256: string;
  /** The part of the recording that the case uses, in milliseconds from its start. */
  readonly startMs?: number;
  readonly endMs?: number;
  /** Set when the evidence is the clip mixed with noise, not the clip itself. */
  readonly mix?: Mix;
}

export interface AudioOutput {
  /** The recordings of the case by their names in `AudioRecipe.clips`. */
  clips: Record<string, Clip>;
}

/** The input names the items of the source in plain text; the evidence is in `output.clips`. */
export type AudioCase = LabeledOutput<Record<string, string>, AudioOutput, string> & {
  split: Split;
  rationale: string;
};

export interface AudioFixture {
  id: string;
  rubric: string;
  real: true;
  cases: AudioCase[];
}

const filled = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';

function checkWindow(clip: Record<string, unknown>): void {
  const { startMs, endMs } = clip;
  if (startMs === undefined && endMs === undefined) return;
  const whole = (value: unknown): value is number => Number.isSafeInteger(value);
  if (!(whole(startMs) && whole(endMs) && startMs >= 0 && endMs > startMs)) {
    throw new TypeError(
      `startMs and endMs must be whole numbers with 0 <= startMs < endMs, got ${describeValue(startMs)} and ${describeValue(endMs)}`,
    );
  }
  if (endMs - startMs > MAX_CLIP_MS) {
    throw new RangeError(
      `the window of a clip is at most ${MAX_CLIP_MS} ms, got ${endMs - startMs}`,
    );
  }
}

function checkPath(value: unknown, name: string): void {
  if (!(typeof value === 'string' && isRelativeFilePath(value))) {
    throw new TypeError(`${name} must be a relative file path, got ${describeValue(value)}`);
  }
}

function checkHash(value: unknown, name: string): void {
  if (!(typeof value === 'string' && HEX_64.test(value))) {
    throw new TypeError(
      `${name} must be 64 lowercase hexadecimal characters, got ${describeValue(value)}`,
    );
  }
}

function checkKeys(value: Record<string, unknown>, known: readonly string[]): void {
  const extra = Object.keys(value).filter((key) => !known.includes(key));
  if (extra.length > 0) throw new TypeError(`has the unknown keys ${describeValue(extra)}`);
}

function checkMix(value: unknown): void {
  if (!isPlainObject(value)) throw new TypeError('must be an object');
  checkKeys(value, ['noise', 'levelDb', 'snrDb', 'sha256']);
  const { noise, levelDb, snrDb } = value;
  if (!isPlainObject(noise)) throw new TypeError('noise must be an object');
  checkKeys(noise, ['path', 'sha256']);
  checkPath(noise['path'], 'noise.path');
  checkHash(noise['sha256'], 'noise.sha256');
  if (!Number.isFinite(levelDb)) {
    throw new TypeError(`levelDb must be a finite number, got ${describeValue(levelDb)}`);
  }
  if (snrDb !== null && !Number.isFinite(snrDb)) {
    throw new TypeError(`snrDb must be a finite number or null, got ${describeValue(snrDb)}`);
  }
  checkHash(value['sha256'], 'sha256');
}

function checkClip(value: unknown): void {
  if (!isPlainObject(value)) throw new TypeError('must be an object');
  checkKeys(value, ['path', 'member', 'sha256', 'startMs', 'endMs', 'mix']);
  checkPath(value['path'], 'path');
  if (value['member'] !== undefined) checkPath(value['member'], 'member');
  checkHash(value['sha256'], 'sha256');
  checkWindow(value);
  if (value['mix'] === undefined) return;
  try {
    checkMix(value['mix']);
  } catch (error) {
    throw new TypeError(`mix ${errorMessage(error)}`, { cause: error });
  }
}

function checkClips(recipe: AudioRecipe, output: unknown): void {
  const clips = isPlainObject(output) ? output['clips'] : undefined;
  if (!isPlainObject(clips)) throw new TypeError('output.clips must be an object');
  if (Object.keys(clips).join() !== recipe.clips.join()) {
    throw new TypeError(
      `output.clips must have the clips ${describeValue(recipe.clips)} in this order, got ${describeValue(Object.keys(clips))}`,
    );
  }
  for (const [name, clip] of Object.entries(clips)) {
    try {
      checkClip(clip);
    } catch (error) {
      throw new TypeError(`output.clips.${name} ${errorMessage(error)}`, { cause: error });
    }
  }
}

/** The first problem of a case: its shape, its label and its recordings. */
function checkAudioCase(recipe: AudioRecipe, item: AudioCase): void {
  const { evalCase, label, rationale, spans } = item;
  if (typeof label !== 'boolean') throw new TypeError('needs a boolean label');
  if (!filled(rationale)) throw new TypeError('rationale must be a nonblank string');
  if (spans !== undefined) throw new TypeError('has spans, which an audio case never has');
  const { input } = evalCase;
  if (!(isPlainObject(input) && Object.values(input).every(filled))) {
    throw new TypeError('input must be an object of nonblank strings');
  }
  if (recipe.reference) {
    // The scorer needs one word after it folds the text, and a tag is no word.
    if (!(filled(evalCase.expected) && /[\p{L}\p{N}]/u.test(evalCase.expected))) {
      throw new TypeError('expected must be a text with a word');
    }
  } else if (evalCase.expected !== undefined) {
    throw new TypeError('has an expected value, which this recipe never reads');
  }
  checkClips(recipe, item.output);
}

function checkIds(fixture: AudioFixture): void {
  const seen = new Set<string>();
  for (const { evalCase } of fixture.cases) {
    if (seen.has(evalCase.id)) {
      throw new TypeError(`${fixture.id}: the case id ${describeValue(evalCase.id)} is used twice`);
    }
    seen.add(evalCase.id);
  }
}

/**
 * Throws the first problem of an audio fixture, as `checkFixture` does for a text recipe: the
 * marker, the counts and labels of the splits, each case (its shape, then its provenance), and the
 * groups. It reads no recording.
 */
export function checkAudioFixture(fixture: AudioFixture): void {
  const recipe = audioRecipeOf(fixture.id);
  if (recipe === undefined) {
    throw new TypeError(`Unknown audio recipe id: ${describeValue(fixture.id)}`);
  }
  if (!isReal(fixture)) throw new TypeError(`${fixture.id}: real must be true, got absent`);
  checkRealCounts(fixture);
  for (const item of fixture.cases) {
    try {
      checkAudioCase(recipe, item);
      checkProvenance(item);
    } catch (error) {
      throw new TypeError(`${fixture.id}: ${item.evalCase.id} ${errorMessage(error)}`, {
        cause: error,
      });
    }
  }
  checkIds(fixture);
  checkGroups(fixture);
}
