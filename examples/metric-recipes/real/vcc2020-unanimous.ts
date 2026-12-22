// Builds the manifest-only VCC follow-up from unanimous listener votes. It does not score audio.
import { readFile } from 'node:fs/promises';
import type { Split } from '../recipes.ts';
import type { AudioCase, Clip } from './shared/audio.ts';
import { runConverter } from './shared/cli.ts';
import type { BuildContext, Converter } from './shared/converter.ts';
import { sha256 } from './shared/hash.ts';
import { openZip, type Zip } from './shared/zip.ts';
import { inStratum, NO_STRATUM, perStratum } from './strata.ts';
import { arrayAt, recordOf, type Stratified, selectBalanced, stringAt } from './support.ts';
import {
  type Judged,
  judgePairs,
  memberOf,
  readPairs,
  VCC2020,
  VCC2020_FILES,
  vcc2020Case,
} from './vcc2020.ts';
import discarded from './vcc2020-discarded-development.json' with { type: 'json' };

const NAME = 'vcc2020-unanimous';
const RECIPE = 'voice-consistency';
const MAPPING = 'vcc2020-unanimous@1';
const SEED = 'trialkit-vcc-unanimous-2';
const CAP = 10;
const PER_LABEL = { development: 40, holdout: 40 };
const SPLITS = ['development', 'holdout'] as const;
const TASKS = ['intra', 'cross'] as const;
// Pin the score-blind partition so reruns keep both genders and all target languages in each split.
const PARTITION = {
  development: { targets: ['TEF2', 'TEM1', 'TFF1', 'TGM1', 'TMF1'], sources: ['SEF1', 'SEM2'] },
  holdout: { targets: ['TEF1', 'TEM2', 'TFM1', 'TGF1', 'TMM1'], sources: ['SEF2', 'SEM1'] },
};
// The discarded development run already scored these conversions, so they cannot enter holdout.
const SPENT_NAMES = new Set(discarded.map(({ id }) => id));
const SPENT_HASHES = new Set(discarded.map(({ sha256: hash }) => hash));
const HASH = /^[0-9a-f]{64}$/;

type Clips = Record<'converted' | 'reference', Clip>;
interface OriginalRecordings {
  readonly names: ReadonlySet<string>;
  readonly hashes: ReadonlySet<string>;
}
interface Candidate {
  readonly item: Judged;
  readonly clips: Clips;
}

export function originalRecordings(input: unknown): OriginalRecordings {
  const where = `${NAME}: original VCC manifest`;
  const manifest = recordOf(input, where);
  const fixtures = arrayAt(manifest, 'fixtures', where);
  const fixture = recordOf(fixtures[0], `${where}.fixtures[0]`);
  if (manifest['name'] !== VCC2020.id || fixtures.length !== 1 || fixture['recipe'] !== RECIPE) {
    throw new Error(`${where}: expected the original voice-consistency fixture`);
  }
  const cases = arrayAt(fixture, 'cases', where);
  const names = new Set<string>();
  const hashes = new Set<string>();
  let development = 0;
  for (const [index, value] of cases.entries()) {
    const at = `${where}.cases[${index}]`;
    const row = recordOf(value, at);
    const id = stringAt(row, 'id', at);
    const group = stringAt(row, 'group', at);
    const split = stringAt(row, 'split', at);
    if (
      !(/^vcc2020-team\d{2}_/.test(id) && /^ref-\w+$/.test(group)) ||
      (split !== 'development' && split !== 'holdout')
    ) {
      throw new Error(`${at}: invalid original case id, reference group or split`);
    }
    names.add(`${id.slice('vcc2020-'.length)}.wav`);
    names.add(`${group}.wav`);
    development += Number(split === 'development');
    const fields = recordOf(row['fields'], `${at}.fields`);
    for (const role of ['converted', 'reference']) {
      const key = `output.clips.${role}.sha256`;
      const hash = stringAt(fields, key, `${at}.fields`);
      if (!HASH.test(hash)) throw new Error(`${at}.fields.${key}: expected a SHA-256 digest`);
      hashes.add(hash);
    }
  }
  if (development !== 80 || cases.length !== 280) {
    throw new Error(`${where}: expected 80 development and 200 holdout cases`);
  }
  return { names, hashes };
}

export async function unanimousCandidates(
  judged: readonly Judged[],
  original: OriginalRecordings,
  clipsOf: (item: Judged) => Promise<Clips>,
): Promise<Candidate[]> {
  const out: Candidate[] = [];
  for (const item of judged) {
    const { converted, reference, scores } = item.pair;
    if (scores.length < 4 || !scores.every((score) => score >= 3 === item.same)) continue;
    if (original.names.has(converted) || original.names.has(reference)) continue;
    const clips = await clipsOf(item);
    if (original.hashes.has(clips.converted.sha256) || original.hashes.has(clips.reference.sha256))
      continue;
    out.push({ item, clips });
  }
  return out;
}

export function selectUnanimous(candidates: readonly Candidate[], perLabel = PER_LABEL) {
  const pool: Stratified<Candidate>[] = [];
  for (const value of candidates) {
    const { item, clips } = value;
    const split = SPLITS.find((candidateSplit) => {
      const { targets, sources } = PARTITION[candidateSplit];
      return targets.includes(item.target) && sources.includes(item.source);
    });
    if (split === undefined) continue;
    const id = item.pair.converted.slice(0, -4);
    if (
      split === 'holdout' &&
      (SPENT_NAMES.has(`vcc2020-${id}`) || SPENT_HASHES.has(clips.converted.sha256))
    )
      continue;
    pool.push({
      id,
      group: item.pair.reference.slice(0, -4),
      label: inStratum(String(item.same), item.task),
      stratum: NO_STRATUM,
      split,
      value,
    });
  }
  const counts = (split: Split) =>
    perStratum({ true: perLabel[split], false: perLabel[split] }, TASKS);
  return selectBalanced({ dataset: NAME, recipe: RECIPE, seed: SEED }, pool, {
    perLabel: { development: counts('development'), holdout: counts('holdout') },
    capPerGroupAndLabel: CAP,
  });
}

export function checkSplitRecordings(cases: readonly AudioCase[]): void {
  const seen = new Map<string, Split>();
  for (const { evalCase, output, split } of cases) {
    for (const [role, clip] of Object.entries(output.clips)) {
      const earlier = seen.get(clip.sha256);
      if (earlier !== undefined && earlier !== split) {
        throw new Error(
          `${NAME}: ${evalCase.id} ${role} (${clip.member ?? clip.path}) was also used in ${earlier}`,
        );
      }
      seen.set(clip.sha256, split);
    }
  }
}

async function readCandidates(context: BuildContext, original: OriginalRecordings) {
  const { info, archives } = VCC2020_FILES;
  const open = async (path: string, hash: string) =>
    openZip((await context.download(VCC2020, path, hash)).file);
  const referenceHash = archives['TAR'];
  if (referenceHash === undefined) throw new Error(`${NAME}: no archive pin for TAR.zip`);
  const referenceZip = await open('TAR.zip', referenceHash);
  const infoZip = await open(info.path, info.sha256);
  const { judged } = judgePairs(readPairs(infoZip.read(info.scores).toString('utf8')));
  judged.sort((a, b) => a.team.localeCompare(b.team, 'en'));
  let teamZip: Zip | undefined;
  let teamPath = '';
  const references = new Map<string, Clip>();
  return unanimousCandidates(judged, original, async (item) => {
    const archive = `T${item.team.slice(4)}`;
    const path = `${archive}.zip`;
    if (teamZip === undefined || path !== teamPath) {
      const hash = archives[archive];
      if (hash === undefined) throw new Error(`${NAME}: no archive pin for ${path}`);
      teamZip = await open(path, hash);
      teamPath = path;
    }
    const member = memberOf(archive, item.task, item.pair.converted);
    const converted = { path, member, sha256: sha256(teamZip.read(member)) };
    const referenceMember = memberOf('TAR', item.task, item.pair.reference);
    let reference = references.get(referenceMember);
    if (reference === undefined) {
      reference = {
        path: 'TAR.zip',
        member: referenceMember,
        sha256: sha256(referenceZip.read(referenceMember)),
      };
      references.set(referenceMember, reference);
    }
    return { converted, reference };
  });
}

export const vcc2020UnanimousConverter: Converter<AudioCase> = {
  name: NAME,
  datasets: [VCC2020],
  async build(context) {
    const originalText = await readFile(
      new URL('./manifests/vcc2020.json', import.meta.url),
      'utf8',
    );
    const candidates = await readCandidates(context, originalRecordings(JSON.parse(originalText)));
    const selected = selectUnanimous(candidates);
    const cases = SPLITS.flatMap((split) =>
      selected[split].map(({ value: { item, clips } }) => {
        const row = vcc2020Case(item, split, clips);
        return {
          ...row,
          evalCase: { ...row.evalCase, metadata: { ...row.evalCase.metadata, mapping: MAPPING } },
        };
      }),
    );
    checkSplitRecordings(cases);
    const pass = candidates.filter(({ item }) => item.same).length;
    return [
      {
        recipe: RECIPE,
        rubric:
          'At least four valid listeners all judged the pair to come from one speaker (3 or 4, pass) or all judged it to come from two speakers (1 or 2, fail).',
        mapping: MAPPING,
        rules: {
          originalManifestSha256: sha256(originalText),
          discardedDevelopment: discarded.length,
          eligible: { pass, fail: candidates.length - pass },
          eligibleByTask: Object.fromEntries(
            TASKS.map((task) => [
              task,
              {
                pass: candidates.filter(({ item }) => item.task === task && item.same).length,
                fail: candidates.filter(({ item }) => item.task === task && !item.same).length,
              },
            ]),
          ),
          partition: PARTITION,
          perLabel: PER_LABEL,
          seed: SEED,
          cap: `at most ${CAP} pairs of one natural recording, task and label in a split`,
        },
        cases,
      },
    ];
  },
};

if (import.meta.main) await runConverter(vcc2020UnanimousConverter, process.argv.slice(2));
