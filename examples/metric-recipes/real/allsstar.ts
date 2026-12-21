// ALLSSTAR speech-in-noise intelligibility (Bradlow et al., SpeechBox, Northwestern University): 139
// talkers read the same 120 HINT sentences, each sentence at one fixed signal-to-noise ratio, and ten
// native-English listeners typed what they heard of every stimulus. This converter makes the
// `speech-intelligibility` fixture of the audio sets ("Audio sets" in spec/calibration.md): the case
// is one stimulus, its reference is the sentence that the talker was asked to read, and its label is
// whether the listeners recognized the words.
//
// The listening experiment played MP3 files that nobody publishes. The converter names the sentence
// recording of the talker in the ESPnet `allsstar_eng` cut of the corpus and the noise of the
// experiment, and rebuilds each stimulus by the published Praat scripts (`real/shared/noise-mix.ts`).
// The repository holds no audio and no sentence text: the set is manifest-only.
//
// Run: node examples/metric-recipes/real/allsstar.ts [--cache DIR] [--check] [--rewrite-manifest]
import { readFile } from 'node:fs/promises';
import { describeValue, errorMessage } from '@trialkit/core/util';
import type { Split } from '../recipes.ts';
import type { AudioCase, Clip } from './shared/audio.ts';
import { runConverter } from './shared/cli.ts';
import type { BuildContext, Converter, FixtureSpec } from './shared/converter.ts';
import { parseCsv } from './shared/csv.ts';
import { type Dataset, provenance } from './shared/dataset.ts';
import type { OpenedArchive } from './shared/download.ts';
import { sha256 } from './shared/hash.ts';
import { readWav, rebuildStimulus, type Wav, wavBytes } from './shared/noise-mix.ts';
import { inParallel } from './shared/pool.ts';
import { SEED } from './shared/selection.ts';
import { inStratum, NO_STRATUM, perStratum } from './strata.ts';
import { countBy, type Stratified, selectBalanced } from './support.ts';

const RECIPE = 'speech-intelligibility';
const MAPPING = 'allsstar-intelligibility@1';
/** The listeners of every stimulus. A stimulus with another number would not be as precise. */
const LISTENERS = 10;
/** The sentences of a HINT list: the numbers 1 to 60 of the response files. */
const SENTENCES = 60;
/**
 * The signal-to-noise ratios of the blocks that have enough passes and enough fails. The other
 * blocks have 45 passes at -4 dB, and 61, 25 and 17 fails at 6 dB, at 8 dB and in quiet.
 */
const STRATA = ['-2', '0', '2', '4'] as const;
/** The stimuli of one talker, signal-to-noise ratio and label in a split. */
const CAP_PER_TALKER = 2;
/** The cases of each label in each split: the same number for each of the four strata (10 and 25). */
const PER_LABEL: Readonly<Record<Split, number>> = { development: 40, holdout: 100 };
/** Members read at the same time: the server of the archive limits the requests that it answers. */
const READS_AT_ONCE = 4;

/** The SpeechBox site: the response files and the noise of the experiment. It has no versions. */
export const ALLSSTAR: Dataset = {
  id: 'allsstar',
  name: 'ALLSSTAR speech-in-noise intelligibility data',
  host: 'web',
  repo: 'speechbox.linguistics.northwestern.edu',
  // The assets of the site carry one date of last modification: 22 November 2026.
  revision: 'allsstar-2026-11-22',
  license: 'CC-BY-4.0 AND LicenseRef-HINT-sentences',
  licenseUrl: 'https://speechbox.linguistics.northwestern.edu/',
  attribution:
    'Ann R. Bradlow, ALLSSTAR: Archive of L1 and L2 Scripted and Spontaneous Transcripts And Recordings (SpeechBox, Northwestern University), CC BY 4.0 under the statement of the SpeechBox home page; the listening experiment is that of Seung-Eun Kim, Bronya R. Chernyak, Joseph Keshet, Matthew Goldrick and Ann R. Bradlow (Psychonomic Bulletin & Review 32, 2025); the response files hold the HINT sentences, which carry no license statement, so the repository holds no sentence text and no listener response',
};

/**
 * The archive that carries the recordings. SpeechBox delivers recordings by e-mail only, so the
 * converter reads the ESPnet cut of the corpus on Hugging Face as a transport. The license and the
 * credit are those of SpeechBox; the cuts and their padding are the work of that recipe.
 */
export const ALLSSTAR_ENG: Dataset = {
  id: 'allsstar-eng',
  name: 'ALLSSTAR English scripted recordings, cut into sentences by the ESPnet allsstar_eng recipe',
  host: 'huggingface',
  repo: 'chenehk/allsstar_eng',
  revision: '2d81802b9461e0fae3afc1ffaff1c53c30d98ea8',
  license: 'CC-BY-4.0',
  licenseUrl: 'https://speechbox.linguistics.northwestern.edu/',
  attribution:
    'Ann R. Bradlow, ALLSSTAR: Archive of L1 and L2 Scripted and Spontaneous Transcripts And Recordings (SpeechBox, Northwestern University), CC BY 4.0; the cut of each recording into sentences and the 0.2 s of silence added on each side come from the ESPnet allsstar_eng recipe (chenehk/allsstar_eng on Hugging Face), not from SpeechBox; the Hugging Face repository names no license',
};

interface Pin {
  readonly path: string;
  readonly sha256: string;
}

/** What the converter pins: the response files and the noise by SHA-256, and the archive. */
export interface Pins {
  readonly responses: { readonly l1: Pin; readonly l2: Pin };
  readonly noise: Pin;
  readonly archive: Pin & { readonly bytes: number };
}

/**
 * The SpeechBox site has no versions, so a changed file stops the run. The archive has the SHA-256
 * of the whole file, which a full download confirmed, and its size. The converter reads the archive
 * by range: it checks the size and the CRC-32 of each member, and the manifest records their SHA-256.
 */
export const PINS: Pins = {
  responses: {
    l1: {
      path: 'assets/allsstar/L1_response_score.csv',
      sha256: '113fb8b734176e3a10da87d3eacf09ca2fe39ad407291ce97dd2aa85a47dd27f',
    },
    l2: {
      path: 'assets/allsstar/L2_response_score.csv',
      sha256: 'e59b2385c0aa92c729524de612bcb17a9900bbefcb7d2af063e94e6baf3a4726',
    },
  },
  noise: {
    path: 'assets/allsstar/LTASmatched_noise.wav',
    sha256: 'ef65a11325e23adcfb81aa7e3d305bab9fbb53c67ea9e3a2fbfeb531874ed4fe',
  },
  archive: {
    path: 'allsstar_eng.zip',
    sha256: 'f0a9e85b3dbc3e5d4ed0f896fc991a0cce24facef3adde2c613bb97082709762',
    bytes: 4_838_183_518,
  },
};

const RUBRIC =
  'A stimulus passes when ten native-English listeners recognized at least 90% of its words on average, and fails when they recognized at most 50%. The stimulus is one sentence of one talker, rebuilt at the level and the signal-to-noise ratio that the listeners heard, and the reference is the sentence that the talker was asked to read. A stimulus between 50% and 90% is left out.';

type ListenerSet = 'L1' | 'L2';

/** One listener's answer to one stimulus, as a response file records it. The text is never read. */
export interface Answer {
  readonly set: ListenerSet;
  readonly listener: number;
  readonly target: string;
  /** The words of the target that Autoscore counted in the answer. */
  readonly correct: number;
  /** The words of the target. */
  readonly words: number;
  readonly hint: number;
  readonly sentence: number;
  /** The block: `-4`, ..., `8` or `Q`. */
  readonly snr: string;
  readonly audio: string;
  readonly speaker: number;
  readonly nativeLanguage: string;
  readonly level: number;
}

const COLUMNS = [
  'id',
  'target',
  'autoscore',
  'numwords',
  'percorrect',
  'hint',
  'sentid',
  'snr',
  'audio',
  'speaker',
  'nativelanguage',
  'level',
] as const;

/** The answers of a response file. `percorrect` must be the accuracy of the words that it counts. */
export function parseAnswers(csv: string, set: ListenerSet): Answer[] {
  const [header = [], ...rows] = parseCsv(csv);
  const where = `allsstar: the ${set} response file`;
  const columns = new Map(header.map((name, index) => [name, index]));
  for (const name of COLUMNS) {
    if (!columns.has(name)) throw new TypeError(`${where} has no column "${name}"`);
  }
  return rows.map((row, index) => {
    const here = `${where}, row ${index + 2}`;
    if (row.length !== header.length) {
      throw new TypeError(`${here} has ${row.length} fields, not ${header.length}`);
    }
    const text = (name: (typeof COLUMNS)[number]) => row[columns.get(name) as number] as string;
    const whole = (name: (typeof COLUMNS)[number]) => {
      const value = Number(text(name));
      if (text(name).trim() === '' || !Number.isSafeInteger(value)) {
        throw new TypeError(
          `${here}: ${name} must be a whole number, got ${describeValue(text(name))}`,
        );
      }
      return value;
    };
    const [correct, words] = [whole('autoscore'), whole('numwords')];
    if (correct < 0 || words < 1 || correct > words) {
      throw new TypeError(`${here}: ${correct} of ${words} words is no accuracy`);
    }
    if (!(Math.abs(Number(text('percorrect')) - (100 * correct) / words) < 1e-6)) {
      throw new TypeError(
        `${here}: percorrect ${describeValue(text('percorrect'))} is not ${correct} of ${words} words`,
      );
    }
    return {
      set,
      listener: whole('id'),
      target: text('target'),
      correct,
      words,
      hint: whole('hint'),
      sentence: whole('sentid'),
      snr: text('snr'),
      audio: text('audio'),
      speaker: whole('speaker'),
      nativeLanguage: text('nativelanguage'),
      level: whole('level'),
    };
  });
}

/** One stimulus with the counts of its listeners. */
export interface Stimulus {
  /** The file that the listeners heard, without `.mp3`: `ALL_049_F_ENG_ENG_HT1_S001_LVL68_SNRn4`. */
  readonly name: string;
  /** The talker: `ALL_049_F_ENG_ENG`. */
  readonly talker: string;
  readonly set: ListenerSet;
  readonly nativeLanguage: string;
  readonly list: number;
  readonly sentence: number;
  /** The signal-to-noise ratio of the block in dB, or `null` in quiet. */
  readonly snrDb: number | null;
  /** The level that the sentence was matched to before the mix, in dB re 20 µPa. */
  readonly levelDb: number;
  /** The sentence that the talker was asked to read. */
  readonly target: string;
  readonly listeners: number;
  /** The words of the target that the listeners got, summed. */
  readonly wordsCorrect: number;
  /** The words of the target, once for each listener. */
  readonly wordsTotal: number;
}

const STIMULUS_NAME =
  /^(ALL_(\d{3})_[FM]_[A-Z]{3}_ENG)_HT[12]_S\d{3}_LVL\d+_SNR(?:[np]\d+|0|q)\.mp3$/;

function stimulusOf(audio: string, answers: readonly Answer[]): Stimulus {
  const found = STIMULUS_NAME.exec(audio);
  const [first] = answers;
  if (found === null || first === undefined) {
    throw new TypeError(
      `allsstar: the stimulus name ${describeValue(audio)} is not ALL_<talker>_HT<list>_S<sentence>_LVL<level>_SNR<snr>.mp3`,
    );
  }
  if (Number(found[2]) !== first.speaker) {
    throw new TypeError(`allsstar: the stimulus ${audio} has the speaker ${first.speaker}`);
  }
  if (
    answers.length !== LISTENERS ||
    new Set(answers.map(({ listener }) => listener)).size !== LISTENERS
  ) {
    throw new TypeError(`allsstar: the stimulus ${audio} needs ${LISTENERS} listeners, each once`);
  }
  return {
    name: audio.replace(/\.mp3$/, ''),
    talker: found[1] as string,
    set: first.set,
    nativeLanguage: first.nativeLanguage,
    list: first.hint,
    sentence: first.sentence,
    snrDb: first.snr === 'Q' ? null : Number(first.snr),
    levelDb: first.level,
    target: first.target,
    listeners: answers.length,
    wordsCorrect: answers.reduce((sum, { correct }) => sum + correct, 0),
    wordsTotal: answers.reduce((sum, { words }) => sum + words, 0),
  };
}

/** The stimuli of the answers, in the order of their first answer. */
export function stimuliOf(answers: readonly Answer[]): Stimulus[] {
  return [...Map.groupBy(answers, ({ audio }) => audio)].map(([audio, rows]) =>
    stimulusOf(audio, rows),
  );
}

/**
 * The label from the words that the listeners got, in whole numbers: at least 9/10 of the words is
 * a pass, and at most 1/2 is a fail.
 */
export function labelOf({ wordsCorrect, wordsTotal }: Stimulus): 'pass' | 'fail' | 'between' {
  if (10 * wordsCorrect >= 9 * wordsTotal) return 'pass';
  return 2 * wordsCorrect <= wordsTotal ? 'fail' : 'between';
}

/** The folder of the archive that holds the sentences of one talker in one list. */
const listFolder = ({ talker, nativeLanguage, list }: Stimulus): string =>
  `allsstar_eng/ALL_${nativeLanguage}_ENG_HT${list}/${talker}_HT${list}`;

const sentenceFile = (sentence: number): string => `${String(sentence).padStart(2, '0')}.wav`;

/** The member of the archive that holds the sentence of a stimulus. */
export const recordingOf = (stimulus: Stimulus): string =>
  `${listFolder(stimulus)}/${sentenceFile(stimulus.sentence)}`;

/**
 * True when the archive holds all 60 sentences of the list of a stimulus. The archive numbers the
 * sentences that it has: after a gap, a number is no longer the number of the sentence.
 */
export function holdsList(members: ReadonlySet<string>, stimulus: Stimulus): boolean {
  const folder = listFolder(stimulus);
  return Array.from({ length: SENTENCES }, (_, index) =>
    members.has(`${folder}/${sentenceFile(index + 1)}`),
  ).every(Boolean);
}

/** The stimuli of each split. A group is a talker and never spans the splits. */
export function selectStimuli(
  pool: readonly Stimulus[],
  perLabel: Readonly<Record<Split, number>> = PER_LABEL,
): Record<Split, Stratified<Stimulus>[]> {
  const candidates: Stratified<Stimulus>[] = pool.flatMap((stimulus) => {
    const label = labelOf(stimulus);
    const block = String(stimulus.snrDb);
    if (label === 'between' || !STRATA.some((snr) => snr === block)) return [];
    return [
      {
        id: stimulus.name,
        group: stimulus.talker,
        label: inStratum(String(label === 'pass'), block),
        stratum: NO_STRATUM,
        value: stimulus,
      },
    ];
  });
  const counts = (split: Split) =>
    perStratum({ true: perLabel[split], false: perLabel[split] }, STRATA);
  return selectBalanced({ dataset: ALLSSTAR.id, recipe: RECIPE, seed: SEED }, candidates, {
    perLabel: { development: counts('development'), holdout: counts('holdout') },
    capPerGroupAndLabel: CAP_PER_TALKER,
  });
}

/** What the converter made of one selected stimulus: its clip and the length of the stimulus. */
export interface Rebuilt {
  readonly clip: Clip;
  readonly samples: number;
  readonly sampleRate: number;
}

const percent = (part: number, whole: number) => ((100 * part) / whole).toFixed(1);

/** The id of the case of a stimulus. */
const caseIdOf = (stimulus: Stimulus): string => `allsstar-${stimulus.name}`;

export function allsstarCase(stimulus: Stimulus, split: Split, rebuilt: Rebuilt): AudioCase {
  const pass = labelOf(stimulus) === 'pass';
  const { wordsCorrect, wordsTotal, listeners } = stimulus;
  return {
    evalCase: {
      id: caseIdOf(stimulus),
      input: { stimulus: `${stimulus.name}.mp3` },
      expected: stimulus.target,
      metadata: provenance(ALLSSTAR, {
        group: stimulus.talker,
        mapping: MAPPING,
        listenerSet: stimulus.set,
        nativeLanguage: stimulus.nativeLanguage,
        list: stimulus.list,
        sentence: stimulus.sentence,
        ...(stimulus.snrDb !== null && { snrDb: stimulus.snrDb }),
        levelDb: stimulus.levelDb,
        listeners,
        wordsCorrect,
        wordsTotal,
        audioMs: Math.round((1000 * rebuilt.samples) / rebuilt.sampleRate),
      }),
    },
    output: { clips: { agent: rebuilt.clip } },
    label: pass,
    rationale: `${listeners} listeners wrote ${wordsCorrect} of the ${wordsTotal} words of the sentence (${percent(wordsCorrect, wordsTotal)}%): ${pass ? 'a pass at 90% or more' : 'a fail at 50% or less'}.`,
    split,
  };
}

export function allsstarFixture(
  picked: Record<Split, readonly Stratified<Stimulus>[]>,
  rebuilt: ReadonlyMap<string, Rebuilt>,
  pool: { answers: number; stimuli: readonly Stimulus[]; gap: number; talkers: number },
  perLabel: Readonly<Record<Split, number>> = PER_LABEL,
): FixtureSpec<AudioCase> {
  const inPool = (label: 'pass' | 'fail' | 'between', block?: string) =>
    pool.stimuli.filter(
      (stimulus) =>
        labelOf(stimulus) === label && (block === undefined || String(stimulus.snrDb) === block),
    ).length;
  const talkersOf = (split: Split) => [...new Set(picked[split].map(({ group }) => group))].sort();
  const bySnr = (split: Split) =>
    countBy(picked[split], ({ value }) => `${value.snrDb} dB ${labelOf(value)}`);
  const bySet = (split: Split) => countBy(picked[split], ({ value }) => value.set);
  const rebuiltOf = (id: string): Rebuilt => {
    const found = rebuilt.get(id);
    if (found === undefined) throw new TypeError(`allsstar: no rebuilt stimulus for ${id}`);
    return found;
  };
  const seconds = (split: Split) => {
    let total = 0;
    for (const { id } of picked[split]) {
      const { samples, sampleRate } = rebuiltOf(id);
      total += samples / sampleRate;
    }
    return Math.round(10 * total) / 10;
  };
  return {
    recipe: RECIPE,
    rubric: RUBRIC,
    mapping: MAPPING,
    rules: {
      source:
        'the response files L1_response_score.csv and L2_response_score.csv of SpeechBox: one row for each answer of a listener to a stimulus, 10 listeners for each stimulus',
      label:
        'the mean word accuracy of the 10 listeners of a stimulus, the words of the target that Autoscore counted over the words of the target: at least 0.90 is pass, at most 0.50 is fail, between is left out',
      reference:
        'the sentence that the talker was asked to read (the target of the response files), unchanged',
      recording:
        'the sentence of the talker (HT1 or HT2, 22,050 Hz, mono) from the ESPnet allsstar_eng cut of the corpus, with 0.2 s of digital silence on each side: a member of allsstar_eng.zip on Hugging Face, read by HTTP range; SpeechBox delivers recordings by e-mail only',
      rebuild: {
        level:
          'the sentence is scaled to the RMS level of the response files, in dB re 20 µPa, as loudness_matching.praat does, and saved with 16 bits',
        noise:
          'the first samples of LTASmatched_noise.wav, from sample 0, are added with the gain RMS(sentence) / 10^(SNR/20) / RMS(whole noise file), as MixSpeechNoise.praat does',
        scale:
          'the sum is scaled to the RMS of the sentence (the option match final intensity to stimulus intensity of MixSpeechNoise.praat, its default)',
        file: 'a WAV file of 16 bits, mono, 22,050 Hz, without fades; the listeners heard MP3 files',
      },
      answers: pool.answers,
      talkers: pool.talkers,
      stimuli: pool.stimuli.length + pool.gap,
      dropped: { gap: pool.gap, between: inPool('between') },
      eligible: { pass: inPool('pass'), fail: inPool('fail') },
      eligibleInStrata: Object.fromEntries(
        STRATA.map((block) => [
          block,
          { pass: inPool('pass', block), fail: inPool('fail', block) },
        ]),
      ),
      strata: `the signal-to-noise ratio of the block, ${STRATA.join(', ')} dB, with the same number of passes and fails in each: the other blocks have too few passes (-4 dB) or too few fails (6 dB, 8 dB and quiet)`,
      group: 'the talker',
      cap: `at most ${CAP_PER_TALKER} stimuli of one talker, signal-to-noise ratio and label in a split`,
      perLabel,
      selectedBySnr: { development: bySnr('development'), holdout: bySnr('holdout') },
      selectedBySet: { development: bySet('development'), holdout: bySet('holdout') },
      selectedTalkers: { development: talkersOf('development'), holdout: talkersOf('holdout') },
      audioSeconds: { development: seconds('development'), holdout: seconds('holdout') },
      limits: {
        status:
          'indicative: the rebuilt stimuli are not the files that the listeners heard, and no check compares them with those files',
        cuts: 'the cut of each sentence and its 0.2 s of padding are those of the ESPnet allsstar_eng recipe, not those of SpeechBox; the experiment cut its sentences by a rule that nothing states',
        level:
          'the level of a stimulus is the one of the response files; the loudness-matching rule of the published script, applied to the cuts of the archive, gives a level 2.9 to 4.4 dB higher for each of the 139 talkers',
        mix: 'the intensity option of the mixing script and the MP3 settings of the experiment are not stated',
        words:
          'Autoscore accepts a compound with or without its space and a number as a digit or a word; the scorer does not',
        sentences:
          'every talker reads the same sentences, so the two splits hold the same sentences; a talker is in one split only',
      },
    },
    cases: (['development', 'holdout'] as const).flatMap((split) =>
      picked[split].map(({ id, value }) => allsstarCase(value, split, rebuiltOf(id))),
    ),
  };
}

/** The answers of both response files. */
async function readAnswers(context: BuildContext, pins: Pins): Promise<Answer[]> {
  const sets = [
    ['L1', pins.responses.l1],
    ['L2', pins.responses.l2],
  ] as const;
  const rows = await Promise.all(
    sets.map(async ([set, { path, sha256: pinned }]) => {
      const { file } = await context.download(ALLSSTAR, path, pinned);
      return parseAnswers(await readFile(file, 'utf8'), set);
    }),
  );
  return rows.flat();
}

/** The clip of a selected stimulus and its rebuild: its sentence from the archive, mixed with the noise. */
async function rebuild(
  stimulus: Stimulus,
  archive: OpenedArchive,
  noise: { wav: Wav; pin: Pin },
  pins: Pins,
): Promise<Rebuilt> {
  const recording = recordingOf(stimulus);
  try {
    const member = await archive.member(recording);
    const sentence = readWav(await readFile(member.file), 'the sentence');
    const made = rebuildStimulus(sentence, noise.wav, stimulus);
    const clip: Clip = {
      path: pins.archive.path,
      member: recording,
      sha256: member.sha256,
      mix: {
        noise: { path: noise.pin.path, sha256: noise.pin.sha256 },
        levelDb: stimulus.levelDb,
        snrDb: stimulus.snrDb,
        sha256: sha256(wavBytes(made)),
      },
    };
    return { clip, samples: made.samples.length, sampleRate: made.sampleRate };
  } catch (error) {
    throw new Error(
      `allsstar: the case ${caseIdOf(stimulus)} (talker ${stimulus.talker}, member ${recording}): ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

/** The converter of the pinned files, which a test replaces with files of its own. */
export function allsstarConverterFor(
  pins: Pins = PINS,
  perLabel: Readonly<Record<Split, number>> = PER_LABEL,
): Converter<AudioCase> {
  return {
    name: ALLSSTAR.id,
    datasets: [ALLSSTAR, ALLSSTAR_ENG],
    async build(context): Promise<FixtureSpec<AudioCase>[]> {
      const answers = await readAnswers(context, pins);
      const noiseFile = await context.download(ALLSSTAR, pins.noise.path, pins.noise.sha256);
      const noise = {
        wav: readWav(await readFile(noiseFile.file), 'allsstar: the noise file'),
        pin: pins.noise,
      };
      const archive = await context.openArchive(ALLSSTAR_ENG, pins.archive);
      const members = new Set(archive.names);
      const all = stimuliOf(answers);
      const stimuli = all.filter((stimulus) => holdsList(members, stimulus));
      const picked = selectStimuli(stimuli, perLabel);
      const rebuilt = new Map(
        await inParallel(
          [...picked.development, ...picked.holdout],
          READS_AT_ONCE,
          async ({ id, value }) => [id, await rebuild(value, archive, noise, pins)] as const,
        ),
      );
      const talkers = new Set(all.map(({ talker }) => talker)).size;
      const pool = { answers: answers.length, stimuli, gap: all.length - stimuli.length, talkers };
      return [allsstarFixture(picked, rebuilt, pool, perLabel)];
    },
  };
}

export const allsstarConverter: Converter<AudioCase> = allsstarConverterFor();

if (import.meta.main) await runConverter(allsstarConverter, process.argv.slice(2));
