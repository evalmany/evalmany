// The Voice Conversion Challenge 2020 listening test (Zhao et al.): English-speaking listeners
// judged whether a converted utterance and a natural recording of the target speaker came from one
// speaker. This converter makes the `voice-consistency` fixture of the audio sets ("Audio sets" in
// spec/calibration.md): the case is that pair, and the label is the majority of the listeners.
//
// The listening test results are CC BY 4.0, and the audio is under the Open Database License 1.0
// with the Database Contents License 1.0. ODbL is a share-alike license, so the set is
// manifest-only: the fixture names the clips by their archive, member and SHA-256, and no audio is
// ever committed. The `license` of the dataset says so, and `allowsSample` refuses a sample.
//
// Run: node examples/metric-recipes/real/vcc2020.ts [--cache DIR] [--check] [--rewrite-manifest]
import { describeValue } from '@evalmany/core/util';
import type { Split } from '../recipes.ts';
import type { AudioCase, Clip } from './shared/audio.ts';
import { runConverter } from './shared/cli.ts';
import type { Converter, FixtureSpec } from './shared/converter.ts';
import { type Dataset, provenance } from './shared/dataset.ts';
import { sha256 } from './shared/hash.ts';
import { SEED } from './shared/selection.ts';
import { openZip, type Zip } from './shared/zip.ts';
import { inStratum, NO_STRATUM, perStratum } from './strata.ts';
import {
  arrayAt,
  numberAt,
  recordOf,
  type Stratified,
  selectBalanced,
  stringAt,
} from './support.ts';

const REVISION = '31f913cd53abcc9c8bb661944194a2e5d9f23e84';
const RECIPE = 'voice-consistency';
const MAPPING = 'vcc2020-similarity@1';
/** The cases of each label in each split, in equal parts for the two tasks. */
const PER_LABEL: Readonly<Record<Split, number>> = { development: 40, holdout: 100 };
const CAP_PER_REFERENCE_AND_LABEL = 10;
const TASKS = ['intra', 'cross'] as const;
type Task = (typeof TASKS)[number];

export const VCC2020: Dataset = {
  id: 'vcc2020',
  name: 'Voice Conversion Challenge 2020 listening test',
  host: 'github',
  repo: 'nii-yamagishilab/VCC2020-listeningtest',
  revision: REVISION,
  license: 'CC-BY-4.0 AND ODbL-1.0 AND DbCL-1.0',
  licenseUrl: `https://github.com/nii-yamagishilab/VCC2020-listeningtest/blob/${REVISION}/README`,
  attribution:
    'Zhao Yi, Wen-Chin Huang, Xiaohai Tian, Junichi Yamagishi, Rohan Kumar Das, Tomi Kinnunen, Zhenhua Ling and Tomoki Toda, Voice Conversion Challenge 2020 listening test data (NII, Nagoya University, NUS, UEF and USTC); the listening test results are CC BY 4.0, and the audio is under the Open Database License 1.0 and the Database Contents License 1.0, so it is named and never redistributed',
};

const RUBRIC =
  'A pair passes when most of the English listeners judged that the converted utterance and the natural recording of the target speaker came from one speaker (3 or 4 on the scale of 4), and fails when most judged that they did not (1 or 2). A pair with as many of one as of the other is left out.';

/** SHA-256 of each archive at the pinned revision. */
export const VCC2020_FILES = {
  info: {
    path: 'VCC2020-listeningtest-info.zip',
    sha256: '9f7cebde16895cef63f9fc3c2738ca29a186eb9206ec773c55a07a0ca6dc5313',
    scores:
      'VCC2020-listeningtest-info/VCC202-listeningtest-scores/VCC2020-scores-EnglishListeners.json',
  },
  /** The natural recordings of the target speakers, and the converted audio of each team. */
  archives: {
    TAR: '623fe06d666050fc8dbede508fcead5990e67361fd8a14f963c35c8ddb5b82d4',
    T01: '2101b485f3e03d19b656b1bb9aaf73b956bd9dc124e3b1d660c7aabaed24d16a',
    T02: '866f6bee2b0db68ed5791fa17e574232b72d1a875a6e259dfa90ac5bf3a4c5e9',
    T03: '13d75f14a96ba318c75e52dd7ba86e8e792141c7a35fd929299058dc37f05496',
    T04: 'ef7f5d67373cae2bad961c9b3bbdad5b13ff393dad52eb2b89c7e4ff884daa9b',
    T05: '4a74545a7fc070f10eb35838f2259dd8d280f16554b5e02527f6b54c3346ed8c',
    T06: '3a1f857dc114c3b62e06eb945be5d0f32a21ce4a591e120525e805c4b1e66c8a',
    T07: '01679a22efe9b7ca8f0535a27f4ca72fd633ab2d66d8c5a1e1b4ae46c7787022',
    T08: '301bdc83a141cfd45d4b7331ce3bfa6b6a974a6eb17da5f75949f5d66dfd5be0',
    T09: 'bfebe88e70c5338138551d86e0eec3f8cfeee5606b5a98fc0b00997b7911b48e',
    T10: '46be7e7d9619f31aa69222919a36816ce34dac55a15957ab9f9121fb2bc70c46',
    T11: '5e2910affa31dd0e1b611f99648e7e9def14751572f08170e83134d042895a7e',
    T12: 'f4d0aff2f10a4d9bff8d1c13dbe1485941b7cd03f0330ef00d43cc37b5082f52',
    T13: 'ca5353b603960d34e4022c55f68a22178e4531f935968136698e6df32101a72a',
    T14: 'd032b3b52a758aee184230e9ae8970ecba8f5aa67edd7b19b5d853ddf345713d',
    T15: '69590355f4af5bdd3d2bc33fa5b7ad98fc6606eddc4fd9a1fc745b74c0060612',
    T16: '598d24d5ca40f83b60c4bb785a072b78c7fd3039554c8619531b175c265eb603',
    T17: '1413185db186254fcecd00a251e477606c2e998dfa3f5e8b05d6636fe05df063',
    T18: '36930fcf2dfcbcb4adafe75a50b1051c438ec0a55a27185fc7ccd66ad933d7ef',
    T19: 'e57f3544655a5ca26812ad88c24ae77ef994e3f80935d98591a692805d9cfb07',
    T20: '0aaf36e2275436279b6b21621d78023d7adc75edc737574863c8ff6fe00b0673',
    T21: '92e9826becfcf6acd1d4168a98465ddde4d7299ed54cdddfd5ac5c5ddc9258f4',
    T22: 'e5b0f87334472cc661723fe7b04ce303af3f5cc3481816d4388a713e761c49a0',
    T23: '1ceb922aeeedf378bc24b74b0826d23ef9928cb102ac7722940c29efa7c0ac40',
    T24: 'f80fcb26f701a6ec28933eea6f924e555ef8885f6a814e3b3a76b976a2658971',
    T25: '7b89296d726fda24ab4adda52e0ee10dbf1899be7bc660f52b2d9b4e69f7eeba',
    T26: '4e4f2acad88ff57fa8517e37a49342926d2cf83305701ca429db616a9de0d4a4',
    T27: 'e99f67d52e4d3a5154120b8dae4eab641b931eafc1c435bda12d279de2a8e923',
    T28: '2df56dfc4d72dc5bd5c3e4e32738db65f93402ae10657127284a62859b0a2cc5',
    T29: '262b7ce8ce97bf1ff6e1b6c95a3d8b242689c71850ba199bbf4d830592d6ee06',
    T30: 'f24f0b3f82fff53f97d4e2f124c82bd828057c2687cd0227d52aa695b7c7f3d2',
    T31: '73cb42c3f1f1083cfedaa313e2e1a32ce811de6cc2f88e63787f138fc75365e8',
    T32: 'aa9fe0196b8ef0e85461b51d3326272d3e68e0d3051d9330b2e0bdb25f711dda',
    T33: 'da505f82d7b4a1a2cc591d72d166ea7831525fd1861a8aa7f4d968758d075c71',
  } as Readonly<Record<string, string>>,
};

/** The question of the scores that asks whether the two samples came from one speaker (scale of 4). */
const SIMILARITY = 'Q2. Speaker similarity (Please ignore the context of the audio)';
/** A score of 3 or 4 says "same speaker", as in the example script of the organizers. */
const SAME_FROM = 3;
/** The natural target recordings (`ref`) and the unconverted source speech (`team34`). */
const NATURAL_FILE = /^(?:ref-|team34_)/;

/** A pair that listeners judged, and what they said. */
export interface Pair {
  /** The file of the converted utterance, `team11_cross-TGM1_SEF1_E30003.wav`. */
  readonly converted: string;
  /** The file of the natural recording of the target speaker, `ref-TGM1_G40024.wav`. */
  readonly reference: string;
  /** The scores of the listeners, 1 to 4. */
  readonly scores: readonly number[];
}

/** A pair with a majority. */
export interface Judged {
  readonly pair: Pair;
  readonly team: string;
  readonly task: Task;
  readonly target: string;
  readonly source: string;
  readonly same: boolean;
  /** The votes for the label and against it: `3-1`. */
  readonly votes: string;
}

/** The valid scores of the similarity question, joined by pair, in the order of the file. */
export function readPairs(scoresText: string): Pair[] {
  const where = 'vcc2020: the English listener scores';
  const file = recordOf(JSON.parse(scoresText), where);
  const scores = arrayAt(recordOf(file['result'], `${where}.result`), 'scores', `${where}.result`);
  const found = new Map<string, { converted: string; reference: string; scores: number[] }>();
  for (const [at, value] of scores.entries()) {
    const here = `${where}.result.scores[${at}]`;
    const row = recordOf(value, here);
    if (recordOf(row['listener'], `${here}.listener`)['state'] !== 'Valid') continue;
    if (
      stringAt(recordOf(row['question'], `${here}.question`), 'sentence', `${here}.question`) !==
      SIMILARITY
    ) {
      continue;
    }
    const samples = recordOf(row['samples'], `${here}.samples`);
    const converted = stringAt(
      recordOf(samples['sample_a'], `${here}.sample_a`),
      'file_name',
      `${here}.sample_a`,
    );
    const reference = stringAt(
      recordOf(samples['sample_b'], `${here}.sample_b`),
      'file_name',
      `${here}.sample_b`,
    );
    const score = numberAt(row, 'score_value', here);
    if (![1, 2, 3, 4].includes(score)) {
      throw new TypeError(`${here}.score_value must be 1, 2, 3 or 4, got ${describeValue(score)}`);
    }
    const key = `${converted}\u0000${reference}`;
    const pair = found.get(key) ?? { converted, reference, scores: [] };
    pair.scores.push(score);
    found.set(key, pair);
  }
  return [...found.values()];
}

const CONVERTED_FILE = /^team(\d{2})_(intra|cross)-(T[A-Z]{2}\d)_(S[A-Z]{2}\d)_E\d+\.wav$/;

/**
 * The pairs of converted speech that have a majority, and how many the other rules left out. The
 * natural pairs (the target against another target recording, the source against the target) are
 * controls, not conversions. A pair with as many scores of 3 or 4 as of 1 or 2 has no majority.
 */
export function judgePairs(pairs: readonly Pair[]): {
  judged: Judged[];
  dropped: { natural: number; ties: number };
} {
  const judged: Judged[] = [];
  const dropped = { natural: 0, ties: 0 };
  for (const pair of pairs) {
    if (NATURAL_FILE.test(pair.converted)) {
      dropped.natural += 1;
      continue;
    }
    const found = CONVERTED_FILE.exec(pair.converted);
    if (found === null) {
      throw new TypeError(`vcc2020: unknown sample name ${describeValue(pair.converted)}`);
    }
    const same = pair.scores.filter((score) => score >= SAME_FROM).length;
    const different = pair.scores.length - same;
    if (same === different) {
      dropped.ties += 1;
      continue;
    }
    judged.push({
      pair,
      team: `team${found[1]}`,
      task: found[2] as Task,
      target: found[3] as string,
      source: found[4] as string,
      same: same > different,
      votes: `${Math.max(same, different)}-${Math.min(same, different)}`,
    });
  }
  return { judged, dropped };
}

const stem = (file: string) => file.replace(/\.wav$/, '');

/** The pairs of each split. A group is the natural recording and never spans the splits. */
export function selectPairs(
  judged: readonly Judged[],
  perLabel: Readonly<Record<Split, number>> = PER_LABEL,
): Record<Split, Stratified<Judged>[]> {
  const candidates: Stratified<Judged>[] = judged.map((item) => ({
    id: stem(item.pair.converted),
    group: stem(item.pair.reference),
    label: inStratum(String(item.same), item.task),
    stratum: NO_STRATUM,
    value: item,
  }));
  const counts = (split: Split) =>
    perStratum({ true: perLabel[split], false: perLabel[split] }, TASKS);
  return selectBalanced({ dataset: VCC2020.id, recipe: RECIPE, seed: SEED }, candidates, {
    perLabel: { development: counts('development'), holdout: counts('holdout') },
    capPerGroupAndLabel: CAP_PER_REFERENCE_AND_LABEL,
  });
}

/**
 * The member of an archive that holds a clip. A team archive `T11.zip` and `TAR.zip` keep the files
 * of the intra-lingual task in `task1/` and of the cross-lingual task in `task2/`; `TAR.zip` has the
 * English recordings twice, once in each folder, so the folder is part of the name.
 */
export function memberOf(archive: string, task: Task, file: string): string {
  return `${archive}/task${task === 'intra' ? 1 : 2}/${file}`;
}

export function vcc2020Case(
  item: Judged,
  split: Split,
  clips: Record<'converted' | 'reference', Clip>,
): AudioCase {
  const { pair } = item;
  return {
    evalCase: {
      id: `vcc2020-${stem(pair.converted)}`,
      input: { converted: stem(pair.converted), reference: stem(pair.reference) },
      metadata: provenance(VCC2020, {
        group: stem(pair.reference),
        mapping: MAPPING,
        team: item.team,
        task: item.task,
        target: item.target,
        source: item.source,
        votes: item.votes,
        listeners: pair.scores.length,
      }),
    },
    output: { clips },
    label: item.same,
    rationale: `Listeners judged the pair ${item.same ? 'one speaker' : 'two speakers'} (votes ${item.votes}).`,
    split,
  };
}

export function vcc2020Fixture(
  picked: Record<Split, readonly Stratified<Judged>[]>,
  clipsOf: (item: Judged) => Record<'converted' | 'reference', Clip>,
  pool: { pairs: number; judged: readonly Judged[]; dropped: { natural: number; ties: number } },
  perLabel: Readonly<Record<Split, number>> = PER_LABEL,
): FixtureSpec<AudioCase> {
  const count = (items: readonly Judged[], keep: (item: Judged) => boolean) =>
    items.filter(keep).length;
  return {
    recipe: RECIPE,
    rubric: RUBRIC,
    mapping: MAPPING,
    rules: {
      source:
        'the valid scores of the English listeners for "Q2. Speaker similarity" (scale of 4), joined by pair of samples',
      label:
        'the majority of the scores: 3 or 4 is same (pass), 1 or 2 is different (fail); a pair with as many of each has no majority and is left out',
      pairs:
        'the converted utterance of a team (team01 to team33) against one natural recording of its target speaker; the controls (ref, team34) are left out',
      clips:
        'the member of the archive of the team (converted) and of TAR.zip (reference); no audio is committed',
      pairsRead: pool.pairs,
      dropped: pool.dropped,
      eligible: {
        pass: count(pool.judged, (item) => item.same),
        fail: count(pool.judged, (item) => !item.same),
      },
      group: 'the natural recording',
      cap: `at most ${CAP_PER_REFERENCE_AND_LABEL} pairs of one natural recording, task and label in a split`,
      strata: 'task (intra or cross), in equal parts for each label',
      perLabel,
      limits: {
        scale:
          'the direction of the scale (1 different, 4 same) follows the example script of the organizers',
        proxy:
          'a pair of converted and natural speech, not two replies of one call; each converted utterance is in one pair',
        audio: 'ODbL 1.0 and DbCL 1.0: the repository holds counts, ids and hashes, never audio',
      },
    },
    cases: (['development', 'holdout'] as const).flatMap((split) =>
      picked[split].map(({ value }) => vcc2020Case(value, split, clipsOf(value))),
    ),
  };
}

/** The converter of the archives `files`: the pinned ones unless a test names others. */
export function vcc2020ConverterFor(
  files: typeof VCC2020_FILES = VCC2020_FILES,
  perLabel: Readonly<Record<Split, number>> = PER_LABEL,
): Converter<AudioCase> {
  return {
    name: VCC2020.id,
    datasets: [VCC2020],
    async build(context): Promise<FixtureSpec<AudioCase>[]> {
      const info = await context.download(VCC2020, files.info.path, files.info.sha256);
      const scores = (await openZip(info.file)).read(files.info.scores).toString('utf8');
      const pairs = readPairs(scores);
      const pool = { pairs: pairs.length, ...judgePairs(pairs) };
      const picked = selectPairs(pool.judged, perLabel);
      const archives = new Map<string, Promise<Zip>>();
      const openArchive = (name: string): Promise<Zip> => {
        const pinned = files.archives[name];
        if (pinned === undefined) throw new TypeError(`vcc2020: no archive ${name}`);
        const open = archives.get(name);
        if (open !== undefined) return open;
        const opened = context
          .download(VCC2020, `${name}.zip`, pinned)
          .then(({ file }) => openZip(file));
        archives.set(name, opened);
        return opened;
      };
      const clipOf = async (archive: string, task: Task, file: string): Promise<Clip> => {
        const member = memberOf(archive, task, file);
        const zip = await openArchive(archive);
        return { path: `${archive}.zip`, member, sha256: sha256(zip.read(member)) };
      };
      const clips = new Map<string, Record<'converted' | 'reference', Clip>>();
      for (const { value } of [...picked.development, ...picked.holdout]) {
        clips.set(value.pair.converted, {
          converted: await clipOf(`T${value.team.slice(4)}`, value.task, value.pair.converted),
          reference: await clipOf('TAR', value.task, value.pair.reference),
        });
      }
      const clipsOf = (item: Judged) => {
        const found = clips.get(item.pair.converted);
        if (found === undefined)
          throw new TypeError(`vcc2020: no clips for ${item.pair.converted}`);
        return found;
      };
      return [vcc2020Fixture(picked, clipsOf, pool, perLabel)];
    },
  };
}

export const vcc2020Converter: Converter<AudioCase> = vcc2020ConverterFor();

if (import.meta.main) await runConverter(vcc2020Converter, process.argv.slice(2));
