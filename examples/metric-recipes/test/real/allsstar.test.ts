// The ALLSSTAR converter: the response files, the label of a stimulus, the selection by talker and
// block, the rebuild of the stimuli, and the files of a conversion of a made-up site and a made-up
// archive. No download, no dataset, no model call.
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  ALLSSTAR,
  ALLSSTAR_ENG,
  type Answer,
  allsstarCase,
  allsstarConverterFor,
  allsstarFixture,
  holdsList,
  labelOf,
  PINS,
  type Pins,
  parseAnswers,
  recordingOf,
  type Stimulus,
  selectStimuli,
  stimuliOf,
} from '../../real/allsstar.ts';
import { type AudioFixture, checkAudioFixture } from '../../real/shared/audio.ts';
import { convert } from '../../real/shared/convert.ts';
import { allowsSample } from '../../real/shared/dataset.ts';
import { sourceUrl } from '../../real/shared/download.ts';
import { noticeText } from '../../real/shared/manifest.ts';
import { readWav, rebuildStimulus, wavBytes } from '../../real/shared/noise-mix.ts';
import { inConversion, sha256, sourceOf, zipOf } from './audio-support.ts';

const SENTENCES = 60;
const BLOCKS = ['-4', '-2', '0', '2', '4', '6', '8', 'Q'];
/** The block of a sentence: each list of 60 sentences has four blocks of 15, the first list from -4 dB. */
const blockOf = (list: number, sentence: number) =>
  BLOCKS[(list - 1) * 4 + Math.floor((sentence - 1) / 15)] as string;
const codeOf = (block: string) => {
  if (block === 'Q') return 'q';
  if (block === '0') return '0';
  return block.startsWith('-') ? `n${block.slice(1)}` : `p${block}`;
};

interface Talker {
  readonly number: number;
  readonly name: string;
  readonly language: string;
  readonly set: 'L1' | 'L2';
  readonly level: number;
}
/** Four L1 talkers and twelve L2 talkers of three languages. */
const TALKERS: readonly Talker[] = Array.from({ length: 16 }, (_, index) => {
  const number = index + 1;
  const language = index < 4 ? 'ENG' : (['GER', 'KOR', 'SPA'][index % 3] as string);
  const gender = index % 2 === 0 ? 'F' : 'M';
  return {
    number,
    name: `ALL_${String(number).padStart(3, '0')}_${gender}_${language}_ENG`,
    language,
    set: index < 4 ? 'L1' : 'L2',
    level: 64 + (index % 5),
  };
});
/** The talker whose first list lacks its last sentence in the archive. */
const SHORT = TALKERS[4] as Talker;

const WORDS = ['azure', 'quartz', 'lantern', 'meadow', 'copper', 'harbor', 'velvet', 'orchid'];
/** An invented sentence of 4 to 7 words. */
function targetOf(list: number, sentence: number): string {
  const at = list * 31 + sentence;
  const words = ['the', WORDS[at % 8], WORDS[(at * 3 + 1) % 8], 'hums', 'softly', 'again', 'today'];
  const sentenceWords = words.slice(0, 4 + (sentence % 4)) as string[];
  return `${sentenceWords.join(' ').replace(/^t/, 'T')}.`;
}
const wordsOf = (sentence: number) => 4 + (sentence % 4);

type Kind = 'pass' | 'fail' | 'between';
const kindOf = (talker: number, list: number, sentence: number): Kind =>
  (['pass', 'pass', 'fail', 'fail', 'between'] as const)[
    (talker * 7 + list * 3 + sentence) % 5
  ] as Kind;
const correctOf = (kind: Kind, words: number) => {
  if (kind === 'pass') return words;
  return kind === 'fail' ? 0 : Math.ceil(0.7 * words);
};

const MARKER = 'zzmarker';
const quote = (text: string) => `"${text.replaceAll('"', '""')}"`;

/** A response file of the talkers of a set: ten listeners for each of the 120 sentences of a talker. */
function responsesOf(set: 'L1' | 'L2'): string {
  const rows = [
    'id,target,response,autoscore,numwords,percorrect,sessid,block,trial,hint,sentid,snr,audio,speaker,gender,nativelanguage,level,timestamp',
  ];
  for (const talker of TALKERS.filter((one) => one.set === set)) {
    for (const list of [1, 2]) {
      for (let sentence = 1; sentence <= SENTENCES; sentence += 1) {
        const block = blockOf(list, sentence);
        const words = wordsOf(sentence);
        const correct = correctOf(kindOf(talker.number, list, sentence), words);
        const audio = `${talker.name}_HT${list}_S${String(sentence).padStart(3, '0')}_LVL${talker.level}_SNR${codeOf(block)}.mp3`;
        for (let listener = 1; listener <= 10; listener += 1) {
          rows.push(
            [
              1000 * talker.number + listener,
              quote(targetOf(list, sentence)),
              quote(`${MARKER}, "heard"\nsomething ${listener}`),
              correct,
              words,
              (100 * correct) / words,
              (list - 1) * 60 + sentence,
              Math.ceil(sentence / 15),
              ((sentence - 1) % 15) + 1,
              list,
              sentence,
              block,
              audio,
              talker.number,
              1,
              talker.language,
              talker.level,
              '2023/09/01 20:53',
            ].join(','),
          );
        }
      }
    }
  }
  return `${rows.join('\n')}\n`;
}

/** Pseudo-random 16-bit samples: the same seed gives the same signal. */
function samples(seed: number, length: number, peak: number): number[] {
  let state = seed;
  return Array.from({ length }, () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return ((state >> 8) % (2 * peak + 1)) - peak;
  });
}
const sentenceFile = (talker: Talker, list: number, sentence: number) =>
  wavBytes({
    sampleRate: 22_050,
    samples: Int16Array.from(samples(talker.number * 1000 + list * 100 + sentence, 2205, 6000)),
  });
const noiseBytes = wavBytes({
  sampleRate: 22_050,
  samples: Int16Array.from(samples(7, 22_050, 8000)),
});

const memberOf = (talker: Talker, list: number, sentence: number) =>
  `allsstar_eng/ALL_${talker.language}_ENG_HT${list}/${talker.name}_HT${list}/${String(sentence).padStart(2, '0')}.wav`;

function archiveEntries(change?: (member: string) => Buffer | undefined) {
  return TALKERS.flatMap((talker) =>
    [1, 2].flatMap((list) =>
      Array.from(
        { length: talker === SHORT && list === 1 ? SENTENCES - 1 : SENTENCES },
        (_, index) => {
          const name = memberOf(talker, list, index + 1);
          return {
            name,
            data: change?.(name) ?? sentenceFile(talker, list, index + 1),
            stored: true,
          };
        },
      ),
    ),
  );
}

const l1Text = responsesOf('L1');
const l2Text = responsesOf('L2');
const archive = zipOf(archiveEntries());
const pins: Pins = {
  responses: {
    l1: { path: PINS.responses.l1.path, sha256: sha256(l1Text) },
    l2: { path: PINS.responses.l2.path, sha256: sha256(l2Text) },
  },
  noise: { path: PINS.noise.path, sha256: sha256(noiseBytes) },
  archive: { path: PINS.archive.path, sha256: sha256(archive), bytes: archive.length },
};
const SMALL = { development: 12, holdout: 12 } as const;
const answersOf = () => [...parseAnswers(l1Text, 'L1'), ...parseAnswers(l2Text, 'L2')];
const poolOf = () => stimuliOf(answersOf());

/** The made-up site and archive; `change` gives a path another file. */
function site(change: (key: string) => Buffer | undefined = () => undefined, log: string[] = []) {
  const served: [string, Uint8Array | string][] = [
    [sourceUrl(ALLSSTAR, pins.responses.l1.path), change('l1') ?? l1Text],
    [sourceUrl(ALLSSTAR, pins.responses.l2.path), change('l2') ?? l2Text],
    [sourceUrl(ALLSSTAR, pins.noise.path), change('noise') ?? noiseBytes],
    [sourceUrl(ALLSSTAR_ENG, pins.archive.path), change('archive') ?? archive],
  ];
  return sourceOf(new Map(served), log);
}

describe('the response files', () => {
  it('has the answers of the listeners without their text', () => {
    const [first] = parseAnswers(l1Text, 'L1');
    expect(first).toEqual({
      set: 'L1',
      listener: 1001,
      target: targetOf(1, 1),
      correct: correctOf(kindOf(1, 1, 1), wordsOf(1)),
      words: wordsOf(1),
      hint: 1,
      sentence: 1,
      snr: '-4',
      audio: `${TALKERS[0]?.name}_HT1_S001_LVL64_SNRn4.mp3`,
      speaker: 1,
      nativeLanguage: 'ENG',
      level: 64,
    });
    expect(JSON.stringify(first)).not.toContain(MARKER);
    expect(parseAnswers(l1Text, 'L1')).toHaveLength(4 * 120 * 10);
  });

  const row = (change: Record<number, string> = {}) => {
    const fields = [
      '1001',
      'The azure lantern hums.',
      'a reply',
      '3',
      '4',
      '75',
      '1',
      '1',
      '1',
      '1',
      '1',
      '-4',
      'ALL_001_F_ENG_ENG_HT1_S001_LVL64_SNRn4.mp3',
      '1',
      '1',
      'ENG',
      '64',
      'time',
    ];
    for (const [at, value] of Object.entries(change)) fields[Number(at)] = value;
    return fields.join(',');
  };
  const header = l1Text.split('\n')[0] as string;
  const file = (...rows: string[]) => [header, ...rows].join('\n');

  it.each([
    ['a missing column', file(row()).replace('autoscore', 'score'), 'has no column "autoscore"'],
    ['a row with too few fields', `${file(row())}\n1,2,3`, 'row 3 has 3 fields, not 18'],
    [
      'a count that is no whole number',
      file(row({ 3: 'x' })),
      'autoscore must be a whole number, got "x"',
    ],
    ['more words right than there are', file(row({ 3: '5' })), '5 of 4 words is no accuracy'],
    [
      'a percorrect that is not the accuracy',
      file(row({ 5: '70' })),
      'percorrect "70" is not 3 of 4 words',
    ],
  ])('refuses %s', (_what, text, message) => {
    expect(() => parseAnswers(text, 'L1')).toThrow(message);
  });
});

describe('a stimulus', () => {
  const answers = (counts: readonly number[], words = 5): Answer[] =>
    counts.map((correct, index) => ({
      set: 'L2',
      listener: index + 1,
      target: 'The azure lantern hums.',
      correct,
      words,
      hint: 1,
      sentence: 7,
      snr: '-2',
      audio: 'ALL_012_M_KOR_ENG_HT1_S007_LVL66_SNRn2.mp3',
      speaker: 12,
      nativeLanguage: 'KOR',
      level: 66,
    }));
  const label = (counts: readonly number[], words?: number) => {
    const [stimulus] = stimuliOf(answers(counts, words));
    return stimulus === undefined ? undefined : labelOf(stimulus);
  };

  it('has the counts of its ten listeners, its talker, its block and its level', () => {
    const [stimulus] = stimuliOf(answers([5, 5, 5, 5, 5, 5, 5, 4, 3, 2]));
    expect(stimulus).toEqual({
      name: 'ALL_012_M_KOR_ENG_HT1_S007_LVL66_SNRn2',
      talker: 'ALL_012_M_KOR_ENG',
      set: 'L2',
      nativeLanguage: 'KOR',
      list: 1,
      sentence: 7,
      snrDb: -2,
      levelDb: 66,
      target: 'The azure lantern hums.',
      listeners: 10,
      wordsCorrect: 44,
      wordsTotal: 50,
    });
    expect(recordingOf(stimulus as Stimulus)).toBe(
      'allsstar_eng/ALL_KOR_ENG_HT1/ALL_012_M_KOR_ENG_HT1/07.wav',
    );
  });

  it('passes at 90% of the words or more and fails at 50% or less, with no rounding', () => {
    expect(label([5, 5, 5, 5, 5, 5, 5, 5, 5, 0])).toBe('pass'); // 45 of 50: exactly 90%
    expect(label([5, 5, 5, 5, 5, 5, 5, 5, 4, 0])).toBe('between'); // 44 of 50
    expect(label([5, 5, 5, 5, 5, 0, 0, 0, 0, 0])).toBe('fail'); // 25 of 50: exactly 50%
    expect(label([5, 5, 5, 5, 5, 1, 0, 0, 0, 0])).toBe('between'); // 26 of 50
  });

  it('does not mean the percentages of the listeners, which are not exact', () => {
    // Six words: 54 of 60 words is exactly 90%, but the mean of the percentages of [6 x 7, 4 x 3] words
    // in floating point is 89.99999999999999. 30 of 60 is exactly 50%, and the mean of its percentages
    // is 50.00000000000001.
    const passing = [6, 6, 6, 6, 6, 6, 6, 4, 4, 4];
    const failing = [6, 6, 6, 6, 4, 1, 1, 0, 0, 0];
    const mean = (counts: readonly number[]) =>
      counts.reduce((sum, correct) => sum + (100 * correct) / 6, 0) / counts.length;
    expect(mean(passing)).toBeLessThan(90);
    expect(mean(failing)).toBeGreaterThan(50);
    expect(label(passing, 6)).toBe('pass');
    expect(label(failing, 6)).toBe('fail');
  });

  it('needs ten listeners, each once, and a name that says its talker', () => {
    expect(() => stimuliOf(answers([5, 5, 5, 5, 5, 5, 5, 5, 5]))).toThrow(
      'needs 10 listeners, each once',
    );
    const twice = answers([5, 5, 5, 5, 5, 5, 5, 5, 5, 5]).map((one, index) => ({
      ...one,
      listener: index === 9 ? 1 : one.listener,
    }));
    expect(() => stimuliOf(twice)).toThrow('needs 10 listeners, each once');
    const other = answers(new Array(10).fill(5)).map((one) => ({ ...one, audio: 'song.mp3' }));
    expect(() => stimuliOf(other)).toThrow('the stimulus name "song.mp3" is not ALL_<talker>');
    const speaker = answers(new Array(10).fill(5)).map((one) => ({ ...one, speaker: 13 }));
    expect(() => stimuliOf(speaker)).toThrow('has the speaker 13');
  });

  it('is in the list of its talker only when the archive has all 60 sentences of that list', () => {
    const [stimulus] = stimuliOf(answers(new Array(10).fill(5)));
    const full = new Set(
      Array.from(
        { length: 60 },
        (_, index) =>
          `allsstar_eng/ALL_KOR_ENG_HT1/ALL_012_M_KOR_ENG_HT1/${String(index + 1).padStart(2, '0')}.wav`,
      ),
    );
    expect(holdsList(full, stimulus as Stimulus)).toBe(true);
    full.delete('allsstar_eng/ALL_KOR_ENG_HT1/ALL_012_M_KOR_ENG_HT1/60.wav');
    expect(holdsList(full, stimulus as Stimulus)).toBe(false);
  });
});

describe('the selection', () => {
  const pool = poolOf().filter(
    (stimulus) => !(stimulus.talker === SHORT.name && stimulus.list === 1),
  );
  const picked = selectStimuli(pool, SMALL);

  it('takes the same number of passes and fails in each of the blocks -2, 0, 2 and 4 dB', () => {
    for (const split of ['development', 'holdout'] as const) {
      for (const block of [-2, 0, 2, 4]) {
        for (const label of ['pass', 'fail']) {
          const own = picked[split].filter(
            ({ value }) => value.snrDb === block && labelOf(value) === label,
          );
          expect(own, `${split} ${block} dB ${label}`).toHaveLength(SMALL[split] / 4);
        }
      }
      expect(picked[split]).toHaveLength(SMALL[split] * 2);
    }
  });

  it('keeps a talker in one split, and takes at most 2 stimuli of a talker, block and label in a split', () => {
    const talkers = (split: 'development' | 'holdout') =>
      new Set(picked[split].map(({ value }) => value.talker));
    expect([...talkers('development')].filter((talker) => talkers('holdout').has(talker))).toEqual(
      [],
    );
    for (const split of ['development', 'holdout'] as const) {
      const counts = new Map<string, number>();
      for (const { value } of picked[split]) {
        const key = `${value.talker} ${value.snrDb} ${labelOf(value)}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      expect(Math.max(...counts.values())).toBeLessThanOrEqual(2);
    }
  });

  it('gives the same stimuli for the same pool in any order, and never one between 50% and 90%', () => {
    const reversed = selectStimuli([...pool].reverse(), SMALL);
    for (const split of ['development', 'holdout'] as const) {
      expect(reversed[split].map(({ id }) => id)).toEqual(picked[split].map(({ id }) => id));
    }
    expect(
      [...picked.development, ...picked.holdout].every(({ value }) => labelOf(value) !== 'between'),
    ).toBe(true);
  });

  it('stops when the pool cannot fill a block', () => {
    expect(() => selectStimuli(pool, { development: 12, holdout: 800 })).toThrow('cannot take');
  });
});

describe('the case of a stimulus', () => {
  const [stimulus] = poolOf().filter((one) => labelOf(one) === 'pass' && one.snrDb === 2);
  const clip = {
    path: 'allsstar_eng.zip',
    member: 'allsstar_eng/x.wav',
    sha256: 'a'.repeat(64),
    mix: {
      noise: { path: 'assets/n.wav', sha256: 'b'.repeat(64) },
      levelDb: 66,
      snrDb: 2,
      sha256: 'c'.repeat(64),
    },
  };

  it('has the sentence as its reference, the clip, the label and the talker as its group', () => {
    const item = allsstarCase(stimulus as Stimulus, 'holdout', {
      clip,
      samples: 22_050,
      sampleRate: 22_050,
    });
    expect(item.label).toBe(true);
    expect(item.evalCase.expected).toBe((stimulus as Stimulus).target);
    expect(item.evalCase.id).toBe(`allsstar-${(stimulus as Stimulus).name}`);
    expect(item.evalCase.input).toEqual({ stimulus: `${(stimulus as Stimulus).name}.mp3` });
    expect(item.output).toEqual({ clips: { agent: clip } });
    expect(item.evalCase.metadata).toMatchObject({
      dataset: 'allsstar',
      group: (stimulus as Stimulus).talker,
      mapping: 'allsstar-intelligibility@1',
      license: 'CC-BY-4.0 AND LicenseRef-HINT-sentences',
      listeners: 10,
      audioMs: 1000,
      snrDb: 2,
    });
    expect(item.rationale).toBe(
      `10 listeners wrote ${(stimulus as Stimulus).wordsCorrect} of the ${(stimulus as Stimulus).wordsTotal} words of the sentence (100.0%): a pass at 90% or more.`,
    );
  });
});

describe('the converter', () => {
  const converter = allsstarConverterFor(pins, SMALL);

  it('is manifest-only, because the response files hold the HINT sentences, and credits the archive as a transport', () => {
    expect(allowsSample(ALLSSTAR)).toBe(false);
    expect(allowsSample(ALLSSTAR_ENG)).toBe(true);
    const notice = noticeText(converter);
    expect(notice).toContain('License: CC-BY-4.0 AND LicenseRef-HINT-sentences');
    expect(notice).toContain('the cut of each recording into sentences');
    expect(notice).toContain(
      'come from the ESPnet allsstar_eng recipe (chenehk/allsstar_eng on Hugging Face), not from SpeechBox',
    );
    expect(notice).toContain(ALLSSTAR_ENG.revision);
  });

  it('writes the fixture outside the committed samples, and the pins of the sources into the manifest', async () => {
    await inConversion(async (folders) => {
      const log: string[] = [];
      const done = await convert(converter, { ...folders, fetch: site(undefined, log) });
      expect(done.sample).toBe('manifest-only');
      expect(done.folder.startsWith(folders.results)).toBe(true);
      expect(done.fixtures[0]?.counts).toEqual({
        development: { true: 12, false: 12 },
        holdout: { true: 12, false: 12 },
      });
      const manifest = JSON.parse(await readFile(done.manifestFile, 'utf8'));
      const [speechbox, mirror] = manifest.datasets as { id: string; files: unknown[] }[];
      const files = [
        { ...pins.responses.l1, bytes: l1Text.length },
        { ...pins.responses.l2, bytes: l2Text.length },
        { ...pins.noise, bytes: noiseBytes.length },
      ];
      expect(speechbox?.files).toEqual(files.sort((a, b) => (a.path < b.path ? -1 : 1)));
      expect(mirror?.files).toEqual([
        { path: pins.archive.path, sha256: pins.archive.sha256, bytes: pins.archive.bytes },
      ]);
      // The archive is read by range, and no request asks for all of it: its end, its central
      // directory, and one request for each of the stimuli.
      const archiveRequests = log.filter((line) =>
        line.startsWith(sourceUrl(ALLSSTAR_ENG, pins.archive.path)),
      );
      expect(archiveRequests.every((line) => line.includes(' bytes='))).toBe(true);
      expect(archiveRequests).toHaveLength(2 + 2 * (SMALL.development + SMALL.holdout));
    });
  });

  it('hashes the member, the noise and the rebuilt stimulus of each case into the manifest', async () => {
    await inConversion(async (folders) => {
      const done = await convert(converter, { ...folders, fetch: site() });
      const fixture = JSON.parse(
        await readFile(done.fixtures[0]?.file ?? '', 'utf8'),
      ) as AudioFixture;
      const manifest = JSON.parse(await readFile(done.manifestFile, 'utf8'));
      const cases = manifest.fixtures[0].cases as { id: string; fields: Record<string, string> }[];
      expect(fixture.cases).toHaveLength(48);
      const noise = readWav(noiseBytes, 'noise');
      for (const item of fixture.cases) {
        const clip = item.output.clips['agent'];
        const talker = TALKERS.find(({ name }) => item.evalCase.id.includes(name)) as Talker;
        const [, list, sentence, snr] = /_HT(\d)_S(\d{3})_LVL\d+_SNR(\w+)$/.exec(
          item.evalCase.id,
        ) as string[];
        const member = sentenceFile(talker, Number(list), Number(sentence));
        expect(clip?.member).toBe(memberOf(talker, Number(list), Number(sentence)));
        expect(clip?.path).toBe(pins.archive.path);
        expect(clip?.sha256).toBe(sha256(member));
        const made = rebuildStimulus(readWav(member, 'member'), noise, {
          levelDb: talker.level,
          snrDb: Number(snr?.replace('n', '-').replace('p', '')),
        });
        expect(clip?.mix?.sha256).toBe(sha256(wavBytes(made)));
        expect(clip?.mix?.noise).toEqual({ path: pins.noise.path, sha256: pins.noise.sha256 });
        const recorded = cases.find(({ id }) => id === item.evalCase.id);
        expect(recorded?.fields['output.clips.agent.sha256']).toBe(clip?.sha256);
        expect(recorded?.fields['output.clips.agent.mix.sha256']).toBe(clip?.mix?.sha256);
        expect(item.evalCase.expected).toMatch(/^The /);
      }
      expect(() => checkAudioFixture(fixture)).not.toThrow();
    });
  });

  it('counts the stimuli of a list that the archive holds in part, and keeps each talker in one split', async () => {
    await inConversion(async (folders) => {
      const done = await convert(converter, { ...folders, fetch: site() });
      const manifest = JSON.parse(await readFile(done.manifestFile, 'utf8'));
      const { rules, cases } = manifest.fixtures[0] as {
        rules: Record<string, unknown> & {
          dropped: Record<string, number>;
          eligible: { pass: number; fail: number };
        };
        cases: { split: string; group: string; id: string }[];
      };
      expect(rules['answers']).toBe(16 * 120 * 10);
      expect(rules['stimuli']).toBe(16 * 120);
      expect(rules['talkers']).toBe(TALKERS.length);
      expect(rules.dropped['gap']).toBe(SENTENCES);
      const total =
        Object.values(rules.dropped).reduce((sum, count) => sum + count, 0) +
        rules.eligible.pass +
        rules.eligible.fail;
      expect(total).toBe(16 * 120);
      expect(cases.some(({ id }) => id.includes(`${SHORT.name}_HT1_`))).toBe(false);
      const groups = (split: string) =>
        new Set(cases.filter((item) => item.split === split).map(({ group }) => group));
      expect([...groups('development')].filter((group) => groups('holdout').has(group))).toEqual(
        [],
      );
    });
  });

  it('holds neither the sentences nor the answers of the listeners in the manifest', async () => {
    await inConversion(async (folders) => {
      const done = await convert(converter, { ...folders, fetch: site() });
      const text = await readFile(done.manifestFile, 'utf8');
      expect(text).not.toContain(MARKER);
      for (const [list, sentence] of [
        [1, 20],
        [1, 33],
        [2, 5],
      ] as const) {
        expect(text).not.toContain(targetOf(list, sentence));
      }
      expect(text).not.toContain('lantern');
      const manifest = JSON.parse(text);
      const [first] = manifest.fixtures[0].cases as { fields: Record<string, string> }[];
      for (const value of Object.values(first?.fields ?? {}))
        expect(value).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  it('rebuilds the same bytes, and refuses a member that changed upstream', async () => {
    await inConversion(async (folders) => {
      const first = await convert(converter, { ...folders, fetch: site() });
      await expect(
        convert(converter, { ...folders, fetch: site(), check: true }),
      ).resolves.toBeDefined();
      const fixture = JSON.parse(
        await readFile(first.fixtures[0]?.file ?? '', 'utf8'),
      ) as AudioFixture;
      const changed = fixture.cases[0]?.output.clips['agent']?.member as string;
      const other = zipOf(
        archiveEntries((member) =>
          member === changed
            ? wavBytes({ sampleRate: 22_050, samples: Int16Array.from(samples(99, 2205, 5000)) })
            : undefined,
        ),
      );
      await inConversion(async (fresh) => {
        const fetch = site((key) => (key === 'archive' ? other : undefined));
        await expect(
          convert(
            allsstarConverterFor(
              { ...pins, archive: { ...pins.archive, sha256: sha256(other), bytes: other.length } },
              SMALL,
            ),
            {
              ...folders,
              cache: fresh.cache,
              fetch,
              check: true,
            },
          ),
        ).rejects.toThrow('differs from the rebuilt bytes');
      });
    });
  });

  it('stops when the archive is gone, also with every member in the cache', async () => {
    await inConversion(async (folders) => {
      await convert(converter, { ...folders, fetch: site() });
      const withoutArchive = sourceOf(
        new Map<string, Uint8Array | string>([
          [sourceUrl(ALLSSTAR, pins.responses.l1.path), l1Text],
          [sourceUrl(ALLSSTAR, pins.responses.l2.path), l2Text],
          [sourceUrl(ALLSSTAR, pins.noise.path), noiseBytes],
        ]),
      );
      await expect(
        convert(converter, { ...folders, fetch: withoutArchive, check: true }),
      ).rejects.toThrow(`${sourceUrl(ALLSSTAR_ENG, pins.archive.path)} answered 404`);
    });
  });

  it.each([
    [
      'an archive of another size than the pin',
      allsstarConverterFor(
        { ...pins, archive: { ...pins.archive, bytes: pins.archive.bytes + 1 } },
        SMALL,
      ),
      site(),
      `has ${pins.archive.bytes} bytes, not the pinned ${pins.archive.bytes + 1}`,
    ],
    [
      'a response file with other bytes',
      converter,
      site((key) => (key === 'l2' ? Buffer.from(`${l2Text}\n`) : undefined)),
      'has SHA-256',
    ],
    [
      'a noise file with other bytes',
      converter,
      site((key) => (key === 'noise' ? Buffer.from(noiseBytes.subarray(0, 100)) : undefined)),
      'has SHA-256',
    ],
  ])('stops at %s', async (_what, wrong, fetch, message) => {
    await inConversion(async (folders) => {
      await expect(convert(wrong, { ...folders, fetch })).rejects.toThrow(message);
    });
  });
});

describe('a rebuild that fails', () => {
  it('names the case, the talker and the member', async () => {
    await inConversion(async (folders) => {
      const first = await convert(allsstarConverterFor(pins, SMALL), { ...folders, fetch: site() });
      const fixture = JSON.parse(
        await readFile(first.fixtures[0]?.file ?? '', 'utf8'),
      ) as AudioFixture;
      const [selected] = fixture.cases;
      const member = selected?.output.clips['agent']?.member as string;
      const talker = TALKERS.find(({ name }) => member.includes(name)) as Talker;
      const silent = zipOf(
        archiveEntries((name) =>
          name === member
            ? wavBytes({ sampleRate: 22_050, samples: new Int16Array(2205) })
            : undefined,
        ),
      );
      const changed = allsstarConverterFor(
        { ...pins, archive: { ...pins.archive, sha256: sha256(silent), bytes: silent.length } },
        SMALL,
      );
      await inConversion(async (fresh) => {
        const fetch = site((key) => (key === 'archive' ? silent : undefined));
        await expect(convert(changed, { ...folders, cache: fresh.cache, fetch })).rejects.toThrow(
          `allsstar: the case ${selected?.evalCase.id} (talker ${talker.name}, member ${member}): the sentence has no signal to scale`,
        );
      });
    });
  });
});

describe('the fixture of a selection', () => {
  it('refuses a selected stimulus that has no rebuild', () => {
    const pool = poolOf();
    const picked = selectStimuli(pool, SMALL);
    const counts = { answers: 0, stimuli: pool, gap: 0, talkers: TALKERS.length };
    expect(() => allsstarFixture(picked, new Map(), counts, SMALL)).toThrow(
      'allsstar: no rebuilt stimulus for',
    );
  });
});
