// The VCC 2020 converter: the scores of the listeners, the majority of a pair, the selection by
// natural recording and task, and the files of a conversion of made-up archives. No download, no
// dataset, no model call.
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { convert } from '../../real/shared/convert.ts';
import { allowsSample } from '../../real/shared/dataset.ts';
import { sourceUrl } from '../../real/shared/download.ts';
import { noticeText } from '../../real/shared/manifest.ts';
import {
  type Judged,
  judgePairs,
  memberOf,
  type Pair,
  readPairs,
  selectPairs,
  VCC2020,
  VCC2020_FILES,
  vcc2020Case,
  vcc2020ConverterFor,
} from '../../real/vcc2020.ts';
import { inConversion, sha256, sourceOf, zipOf } from './audio-support.ts';

const SIMILARITY = 'Q2. Speaker similarity (Please ignore the context of the audio)';
const QUALITY = 'Q1. Audio quality';

const score = (
  converted: string,
  reference: string,
  value: number,
  more: { state?: string; sentence?: string } = {},
) => ({
  score_value: value,
  listener: { state: more.state ?? 'Valid' },
  question: { sentence: more.sentence ?? SIMILARITY, evaluation_method: 'Grade4' },
  samples: { sample_a: { file_name: converted }, sample_b: { file_name: reference } },
});
const scoresText = (rows: readonly unknown[]) => JSON.stringify({ result: { scores: rows } });

describe('the scores of the listeners', () => {
  it('joins the valid scores of the similarity question by pair, in the order of the file', () => {
    const pairs = readPairs(
      scoresText([
        score('team01_intra-TEF1_SEF1_E30001.wav', 'ref-TEF1_E30021.wav', 4),
        score('team02_intra-TEF1_SEF1_E30001.wav', 'ref-TEF1_E30021.wav', 1),
        score('team01_intra-TEF1_SEF1_E30001.wav', 'ref-TEF1_E30021.wav', 3),
        score('team01_intra-TEF1_SEF1_E30001.wav', 'ref-TEF1_E30021.wav', 1, { state: 'Invalid' }),
        score('team01_intra-TEF1_SEF1_E30001.wav', 'ref-TEF1_E30021.wav', 4, { sentence: QUALITY }),
      ]),
    );
    expect(pairs).toEqual([
      {
        converted: 'team01_intra-TEF1_SEF1_E30001.wav',
        reference: 'ref-TEF1_E30021.wav',
        scores: [4, 3],
      },
      {
        converted: 'team02_intra-TEF1_SEF1_E30001.wav',
        reference: 'ref-TEF1_E30021.wav',
        scores: [1],
      },
    ]);
  });

  it('refuses a score off the scale of 4, a missing field and text that is no JSON', () => {
    const one = (value: number) => scoresText([score('a.wav', 'b.wav', value)]);
    expect(() => readPairs(one(5))).toThrow('score_value must be 1, 2, 3 or 4, got 5');
    expect(() => readPairs(one(0))).toThrow('score_value must be 1, 2, 3 or 4, got 0');
    expect(() => readPairs(JSON.stringify({ result: {} }))).toThrow('scores must be an array');
    expect(() => readPairs('{')).toThrow(SyntaxError);
  });
});

const pair = (converted: string, ...scores: number[]): Pair => ({
  converted,
  reference: 'ref-TGM1_G40024.wav',
  scores,
});

describe('the majority of a pair', () => {
  it('says same for more scores of 3 or 4 and different for more of 1 or 2, with the votes for the label', () => {
    const { judged, dropped } = judgePairs([
      pair('team11_cross-TGM1_SEF1_E30003.wav', 4, 3, 1),
      pair('team12_intra-TEM2_SEM1_E30001.wav', 1, 2, 3),
      pair('team13_cross-TFF1_SEF2_E30004.wav', 4, 4, 4, 4),
    ]);
    expect(dropped).toEqual({ natural: 0, ties: 0 });
    expect(
      judged.map(({ same, votes, team, task, target, source }) => ({
        same,
        votes,
        team,
        task,
        target,
        source,
      })),
    ).toEqual([
      { same: true, votes: '2-1', team: 'team11', task: 'cross', target: 'TGM1', source: 'SEF1' },
      { same: false, votes: '2-1', team: 'team12', task: 'intra', target: 'TEM2', source: 'SEM1' },
      { same: true, votes: '4-0', team: 'team13', task: 'cross', target: 'TFF1', source: 'SEF2' },
    ]);
  });

  it('leaves out a tie, and the controls: the natural recordings and the source speech', () => {
    const { judged, dropped } = judgePairs([
      pair('team11_cross-TGM1_SEF1_E30003.wav', 4, 1),
      pair('team34_cross-TFF1_SEM1_E30004.wav', 1, 1),
      pair('ref-TGM1_E30022.wav', 4, 4),
      pair('team11_cross-TGM1_SEF1_E30004.wav', 3),
    ]);
    expect(dropped).toEqual({ natural: 2, ties: 1 });
    expect(judged.map(({ pair: { converted } }) => converted)).toEqual([
      'team11_cross-TGM1_SEF1_E30004.wav',
    ]);
  });

  it('refuses a sample name that it does not know', () => {
    expect(() => judgePairs([pair('system7_cross-TGM1_SEF1_E30003.wav', 4)])).toThrow(
      'unknown sample name "system7_cross-TGM1_SEF1_E30003.wav"',
    );
  });
});

describe('the selection', () => {
  const refs = {
    intra: ['ref-TEF1_E30021', 'ref-TEF1_E30022', 'ref-TEF1_E30023'],
    cross: ['ref-TGF1_E30021', 'ref-TGF1_E30022', 'ref-TGF1_E30023'],
  };
  /** Per task, 3 natural recordings with 40 pairs each: 20 same and 20 different. */
  const pool: Judged[] = (['intra', 'cross'] as const).flatMap((task) =>
    refs[task].flatMap((reference, at) =>
      Array.from({ length: 40 }, (_, index) => ({
        pair: {
          converted: `team${String(index).padStart(2, '0')}_${task}-T${at}_S${index}_E${at}.wav`,
          reference: `${reference}.wav`,
          scores: [4],
        },
        team: `team${String(index).padStart(2, '0')}`,
        task,
        target: `T${at}`,
        source: `S${index}`,
        same: index % 2 === 0,
        votes: '1-0',
      })),
    ),
  );

  it('takes the same share of each label from each task, and keeps a natural recording in one split', () => {
    const picked = selectPairs(pool, { development: 10, holdout: 20 });
    for (const [split, count] of [
      ['development', 10],
      ['holdout', 20],
    ] as const) {
      for (const task of ['intra', 'cross']) {
        for (const same of [true, false]) {
          const own = picked[split].filter(
            ({ value }) => value.task === task && value.same === same,
          );
          expect(own).toHaveLength(count / 2);
        }
      }
    }
    const groups = (split: 'development' | 'holdout') =>
      new Set(picked[split].map(({ group }) => group));
    expect([...groups('development')].filter((group) => groups('holdout').has(group))).toEqual([]);
  });

  it('gives the same pairs for the same pool in any order', () => {
    const forward = selectPairs(pool, { development: 10, holdout: 20 });
    const reversed = selectPairs([...pool].reverse(), { development: 10, holdout: 20 });
    expect(reversed.holdout.map(({ id }) => id)).toEqual(forward.holdout.map(({ id }) => id));
    expect(reversed.development.map(({ id }) => id)).toEqual(
      forward.development.map(({ id }) => id),
    );
  });

  it('names the archive and the folder of a clip by the task', () => {
    expect(memberOf('T11', 'cross', 'team11_cross-TGM1_SEF1_E30003.wav')).toBe(
      'T11/task2/team11_cross-TGM1_SEF1_E30003.wav',
    );
    expect(memberOf('TAR', 'intra', 'ref-TEF1_E30021.wav')).toBe('TAR/task1/ref-TEF1_E30021.wav');
  });

  it('gives the case both clips, the label, the votes and the natural recording as its group', () => {
    const item = pool[1] as Judged;
    const clip = (path: string) => ({ path, member: `x/${path}`, sha256: 'c'.repeat(64) });
    const made = vcc2020Case(item, 'holdout', {
      converted: clip('T01.zip'),
      reference: clip('TAR.zip'),
    });
    expect(made.label).toBe(false);
    expect(made.output.clips['converted']?.path).toBe('T01.zip');
    expect(made.evalCase.metadata).toMatchObject({
      group: 'ref-TEF1_E30021',
      task: 'intra',
      votes: '1-0',
      mapping: 'vcc2020-similarity@1',
    });
    expect(made.rationale).toBe('Listeners judged the pair two speakers (votes 1-0).');
  });
});

const TEAMS = Array.from({ length: 10 }, (_, index) => `team${String(index + 1).padStart(2, '0')}`);
const TASKS = [
  ['intra', 'task1', 'TEF1', ['ref-TEF1_E30021.wav', 'ref-TEF1_E30022.wav', 'ref-TEF1_E30023.wav']],
  ['cross', 'task2', 'TGF1', ['ref-TGF1_G40021.wav', 'ref-TGF1_G40022.wav', 'ref-TGF1_G40023.wav']],
] as const;
const wav = (name: string) => Buffer.from(`RIFF a clip named ${name}`);

/** Each team converts 5 utterances for each task: the first three are judged the same speaker. */
function judgedUtterances() {
  const rows: unknown[] = [];
  const archives = new Map<string, { name: string; data: Buffer }[]>();
  for (const [index, team] of TEAMS.entries()) {
    const number = team.slice(4);
    const members = archives.get(`T${number}`) ?? [];
    archives.set(`T${number}`, members);
    for (const [task, folder, target, references] of TASKS) {
      for (let utterance = 1; utterance <= 5; utterance += 1) {
        const converted = `${team}_${task}-${target}_SEF1_E3000${utterance}.wav`;
        members.push({ name: `T${number}/${folder}/${converted}`, data: wav(converted) });
        const reference = references[(index + utterance) % 3] as string;
        const votes = (index + utterance) % 2 === 0 ? [4, 4, 3, 1] : [1, 2, 1, 4];
        rows.push(...votes.map((value) => score(converted, reference, value)));
      }
    }
  }
  return { rows, archives };
}

describe('the converter', () => {
  const { rows, archives } = judgedUtterances();
  const tar = TASKS.flatMap(([, folder, , references]) =>
    references.map((name) => ({ name: `TAR/${folder}/${name}`, data: wav(name) })),
  );
  // Archives that the pins name: the information archive, the natural recordings and each team.
  const scoresName = 'info/VCC2020-scores-EnglishListeners.json';
  const infoZip = zipOf([{ name: scoresName, data: scoresText(rows) }]);
  const zips = new Map<string, Buffer>([
    ['TAR', zipOf(tar)],
    ...[...archives].map(([name, members]) => [name, zipOf(members)] as const),
  ]);
  const files: typeof VCC2020_FILES = {
    info: { path: VCC2020_FILES.info.path, sha256: sha256(infoZip), scores: scoresName },
    archives: Object.fromEntries([...zips].map(([name, bytes]) => [name, sha256(bytes)])),
  };
  const small = { development: 10, holdout: 10 } as const;
  const converter = vcc2020ConverterFor(files, small);

  function site(change?: (path: string) => Buffer | undefined) {
    const served = new Map<string, Uint8Array | string>([
      [sourceUrl(VCC2020, files.info.path), change?.(files.info.path) ?? infoZip],
    ]);
    for (const [name, bytes] of zips) {
      served.set(sourceUrl(VCC2020, `${name}.zip`), change?.(`${name}.zip`) ?? bytes);
    }
    return sourceOf(served);
  }

  it('is manifest-only, because the audio is under the ODbL, and says so in the notice', () => {
    expect(allowsSample(VCC2020)).toBe(false);
    const notice = noticeText(converter);
    expect(notice).toContain('License: CC-BY-4.0 AND ODbL-1.0 AND DbCL-1.0');
    expect(notice).toContain('Voice Conversion Challenge 2020');
    expect(notice).toContain('never redistributed');
  });

  it('writes the fixture outside the committed samples, and the hashes of the clips into the manifest', async () => {
    await inConversion(async (folders) => {
      const done = await convert(converter, { ...folders, fetch: site() });
      expect(done.sample).toBe('manifest-only');
      expect(done.folder.startsWith(folders.results)).toBe(true);
      expect(await readdir(folders.samples).catch(() => [])).toEqual([]);
      expect(done.fixtures[0]?.counts).toEqual({
        development: { true: 10, false: 10 },
        holdout: { true: 10, false: 10 },
      });
      const fixture = JSON.parse(await readFile(done.fixtures[0]?.file ?? '', 'utf8'));
      const manifest = JSON.parse(await readFile(done.manifestFile, 'utf8'));
      const cases = manifest.fixtures[0].cases as { id: string; fields: Record<string, string> }[];
      for (const item of fixture.cases) {
        const { converted, reference } = item.output.clips;
        expect(converted.sha256).toBe(sha256(wav(converted.member.split('/').pop())));
        expect(reference.path).toBe('TAR.zip');
        const recorded = cases.find(({ id }) => id === item.evalCase.id);
        expect(recorded?.fields['output.clips.converted.sha256']).toBe(converted.sha256);
        expect(recorded?.fields['output.clips.reference.sha256']).toBe(reference.sha256);
      }
      const dropped = manifest.fixtures[0].rules.dropped;
      expect(dropped).toEqual({ natural: 0, ties: 0 });
      // Only the archives that the selected pairs use are read.
      const read = (manifest.datasets[0].files as { path: string }[]).map(({ path }) => path);
      expect(read).toContain('TAR.zip');
      expect(read).toContain(files.info.path);
      expect(existsSync(join(done.folder, 'NOTICE'))).toBe(true);
    });
  });

  it('rebuilds the same manifest, and refuses an archive with other bytes than the pinned ones', async () => {
    await inConversion(async (folders) => {
      await convert(converter, { ...folders, fetch: site() });
      await expect(
        convert(converter, { ...folders, fetch: site(), check: true }),
      ).resolves.toBeDefined();
      await inConversion(async (other) => {
        const fetch = site((path) =>
          path === 'TAR.zip' ? zipOf([{ name: 'x', data: 'y' }]) : undefined,
        );
        await expect(
          convert(converter, { ...folders, cache: other.cache, fetch, check: true }),
        ).rejects.toThrow('not the pinned');
      });
    });
  });
});
