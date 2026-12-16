// The ICSI and MRDA converter: the acts of the annotation files, the overlaps that the tags define,
// the selection by meeting, and the files of a conversion of a made-up archive. No download, no
// dataset, no model call.
import { readFile, writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  type Act,
  AFTER_MS,
  BEFORE_MS,
  channelPath,
  FLOOR_MS,
  ICSI,
  ICSI_FILES,
  INTERRUPTER_MS,
  icsiCase,
  icsiMrdaConverterFor,
  type Overlap,
  overlapsOf,
  parseActs,
  selectOverlaps,
  windowOf,
} from '../../real/icsi-mrda.ts';
import { convert } from '../../real/shared/convert.ts';
import { allowsSample } from '../../real/shared/dataset.ts';
import { sourceUrl } from '../../real/shared/download.ts';
import { noticeText } from '../../real/shared/manifest.ts';
import { inConversion, sha256, sourceOf, zipOf } from './audio-support.ts';

const tag = (
  id: string,
  start: string,
  end: string,
  more: { type?: string | null; channel?: string } = {},
) =>
  `<dialogueact nite:id="${id}" starttime="${start}" endtime="${end}"${
    more.type === null ? '' : ` type="${more.type ?? 's'}" original-type="${more.type ?? 's'}"`
  } channel="${more.channel ?? 'c0'}" participant="me001"><nite:child href="x.xml#id(w.1)"/></dialogueact>`;
const xmlOf = (...tags: string[]) =>
  `<?xml version="1.0" encoding="ISO-8859-1"?>\n<nite:root nite:id="x" xmlns:nite="http://nite.sourceforge.net/">\n${tags.join('\n')}\n</nite:root>`;

describe('the acts of an annotation file', () => {
  it('reads the id, the tag, the channel and the times in whole milliseconds', () => {
    const { acts, unusable } = parseActs(
      xmlOf(
        tag('M.A.dialogueact1', '3.36', '3.89'),
        tag('M.A.dialogueact3', '1.005', '7.421', { type: 's.%-', channel: 'cb' }),
      ),
      'M',
      'A',
    );
    expect(unusable).toBe(0);
    expect(acts).toEqual([
      {
        id: 'M.A.dialogueact1',
        meeting: 'M',
        speaker: 'A',
        channel: '0',
        start: 3360,
        end: 3890,
        type: 's',
      },
      {
        id: 'M.A.dialogueact3',
        meeting: 'M',
        speaker: 'A',
        channel: 'B',
        start: 1005,
        end: 7421,
        type: 's.%-',
      },
    ]);
  });

  it('names the file of a hexadecimal channel by its capital letter', () => {
    expect(channelPath('M', 'B')).toBe('ami/ICSIsignals/SPH/M/chanB.sph');
  });

  it('counts an act without a type or on a channel with no signal, and does not take original-type for a type', () => {
    const { acts, unusable } = parseActs(
      xmlOf(
        tag('M.A.dialogueact1', '1', '2'),
        tag('M.A.dialogueact2', '2', '3', { type: null }),
        tag('M.A.dialogueact3', '3', '4', { channel: '2c0' }),
        tag('M.A.dialogueact4', '4', '5', { channel: 'c' }),
      ),
      'M',
      'A',
    );
    expect(acts.map(({ id }) => id)).toEqual(['M.A.dialogueact1']);
    expect(unusable).toBe(3);
  });

  it('refuses an act that has no id, ends before it starts or has no time', () => {
    expect(() =>
      parseActs('<dialogueact starttime="1" endtime="2" type="s" channel="c0">', 'M', 'A'),
    ).toThrow('has no id');
    expect(() => parseActs(xmlOf(tag('M.A.dialogueact1', '5', '4')), 'M', 'A')).toThrow(
      'M.A.dialogueact1 ends before it starts',
    );
    expect(() => parseActs(xmlOf(tag('M.A.dialogueact1', 'x', '4')), 'M', 'A')).toThrow(
      'has the time "x", not a number of seconds',
    );
  });
});

/** An act of speaker `speaker` of the made-up meeting M, from `start` to `end` in milliseconds. */
function act(
  speaker: string,
  start: number,
  end: number,
  type: string,
  id = `${speaker}${start}`,
): Act {
  return { id, meeting: 'M', speaker, channel: speaker === 'A' ? '0' : '1', start, end, type };
}

/** The one overlap of a list, or a failure. */
function only(overlaps: readonly Overlap[]): Overlap {
  if (overlaps.length !== 1) throw new Error(`expected one overlap, got ${overlaps.length}`);
  return overlaps[0] as Overlap;
}

describe('the overlaps that the tags define', () => {
  it('finds an interruption: the overlapped act is tagged %-, and the other speaker takes over for a second', () => {
    const overlap = only(overlapsOf([act('A', 0, 4000, 's.%-'), act('B', 2000, 3500, 's')]));
    expect(overlap).toMatchObject({
      interruption: true,
      overlapped: { speaker: 'A' },
      overlapping: { speaker: 'B', start: 2000 },
    });
  });

  it.each(['%-', 's.%-', 's^bk|s.%-', 'fg|%-', 's^aa|%-'])(
    'takes %s as the mark of an interruption',
    (type) => {
      expect(overlapsOf([act('A', 0, 4000, type), act('B', 2000, 3500, 's')])).toHaveLength(1);
    },
  );

  it('keeps the limits of the rule: the floor, the length of the interrupter and the end of the act', () => {
    expect(FLOOR_MS).toBe(300);
    expect(INTERRUPTER_MS).toBe(1000);
    const interrupted = (start: number, length: number) =>
      overlapsOf([act('A', 0, 4000, 's.%-'), act('B', start, start + length, 's')]);
    expect(interrupted(300, 1000)).toHaveLength(1);
    expect(interrupted(299, 1000)).toHaveLength(0);
    expect(interrupted(2000, 999)).toHaveLength(0);
    // The overlapping act must start inside the overlapped act.
    expect(interrupted(4000, 2000)).toHaveLength(0);
    expect(interrupted(3999, 2000)).toHaveLength(1);
  });

  it.each(['%--', '%', 'b', 'x', 'z', 'b.%-'])(
    'never takes an act tagged %s for the overlapped act of an interruption',
    (type) => {
      expect(overlapsOf([act('A', 0, 4000, type), act('B', 2000, 3500, 's')])).toEqual([]);
    },
  );

  it.each(['b', 'b.%', 'x', 'z', '%'])(
    'does not take an act tagged %s for an interrupter',
    (type) => {
      expect(overlapsOf([act('A', 0, 4000, 's.%-'), act('B', 2000, 3500, type)])).toEqual([]);
    },
  );

  it('takes a floor grabber for an interrupter', () => {
    expect(overlapsOf([act('A', 0, 4000, 's.%-'), act('B', 2000, 3500, 'fg|s')])).toHaveLength(1);
  });

  it('finds a backchannel: the pure tag b inside an act that goes on', () => {
    const overlap = only(overlapsOf([act('A', 0, 6000, 's^df'), act('B', 2000, 2300, 'b')]));
    expect(overlap).toMatchObject({
      interruption: false,
      overlapping: { speaker: 'B', type: 'b' },
    });
  });

  it('keeps the limits of a backchannel: the act goes on for half a second, and has no disruption', () => {
    const backchannel = (end: number) =>
      overlapsOf([act('A', 0, end, 's'), act('B', 2000, 2300, 'b')]);
    expect(backchannel(2500)).toHaveLength(1);
    expect(backchannel(2499)).toHaveLength(0);
    for (const type of ['s.%--', 's.%', '%--', 's.%--:s', 'fh|%--']) {
      expect(overlapsOf([act('A', 0, 6000, type), act('B', 2000, 2300, 'b')])).toEqual([]);
    }
    expect(overlapsOf([act('A', 0, 6000, 's'), act('B', 2000, 2300, 'b.%')])).toEqual([]);
  });

  it('does not make a backchannel of a longer act, or an interruption of a backchannel', () => {
    expect(overlapsOf([act('A', 0, 6000, 's'), act('B', 2000, 3500, 's')])).toEqual([]);
    expect(overlapsOf([act('A', 0, 6000, 's.%-'), act('B', 2000, 2300, 'b')])).toEqual([]);
  });

  it('never overlaps a speaker with himself', () => {
    expect(overlapsOf([act('A', 0, 4000, 's.%-'), act('A', 2000, 3500, 's', 'A2000b')])).toEqual(
      [],
    );
  });

  it('makes one overlap for each overlapped act, with the first overlapping act that fits', () => {
    const found = overlapsOf([
      act('A', 0, 8000, 's'),
      act('B', 1000, 1250, 'b', 'early'),
      act('B', 3000, 3250, 'b', 'later'),
    ]);
    expect(found.map(({ overlapping }) => overlapping.id)).toEqual(['early']);
    const second = overlapsOf([
      act('A', 0, 4000, 's.%-'),
      act('B', 1000, 1500, 's', 'short'),
      act('B', 2000, 3500, 's', 'long'),
    ]);
    expect(second.map(({ overlapping }) => overlapping.id)).toEqual(['long']);
  });

  it('lists the overlaps in the order of the overlapped acts, whatever the order of the input', () => {
    const acts = [
      act('A', 20000, 26000, 's'),
      act('B', 22000, 22300, 'b'),
      act('A', 0, 4000, 's.%-'),
      act('B', 2000, 3500, 's'),
    ];
    const forward = overlapsOf(acts).map(({ overlapped }) => overlapped.start);
    expect(forward).toEqual([0, 20000]);
    expect(overlapsOf([...acts].reverse()).map(({ overlapped }) => overlapped.start)).toEqual(
      forward,
    );
  });

  it('cuts a window from 5 s before the onset to 2 s after it, and not before the start of the meeting', () => {
    expect([BEFORE_MS, AFTER_MS]).toEqual([5000, 2000]);
    const far = only(overlapsOf([act('A', 0, 40000, 's.%-'), act('B', 12345, 14000, 's')]));
    expect(windowOf(far)).toEqual({ startMs: 7345, endMs: 14345 });
    const near = only(overlapsOf([act('A', 0, 4000, 's.%-'), act('B', 3000, 4500, 's')]));
    expect(windowOf(near)).toEqual({ startMs: 0, endMs: 5000 });
  });
});

describe('the selection and the case', () => {
  /** Eight meetings with 20 interruptions and 20 backchannels each. */
  const meetings = Array.from({ length: 8 }, (_, index) => `M${index}`);
  const pool = meetings.flatMap((meeting) =>
    Array.from({ length: 20 }, (_, index) => {
      const at = index * 30_000;
      const id = (speaker: string, kind: string) => `${meeting}.${speaker}.${kind}${index}`;
      const make = (
        speaker: string,
        start: number,
        end: number,
        type: string,
        kind: string,
      ): Act => ({
        id: id(speaker, kind),
        meeting,
        speaker,
        channel: speaker === 'A' ? '0' : '1',
        start: at + start,
        end: at + end,
        type,
      });
      return overlapsOf([
        make('A', 0, 4000, 's.%-', 'i'),
        make('B', 2000, 3500, 's', 'i'),
        make('A', 10_000, 16_000, 's', 'b'),
        make('B', 12_000, 12_300, 'b', 'b'),
      ]);
    }).flat(),
  );

  it('takes the counts of each label in each split, and keeps a meeting in one split', () => {
    expect(pool).toHaveLength(8 * 40);
    const picked = selectOverlaps(pool, { development: 10, holdout: 30 });
    for (const [split, count] of [
      ['development', 10],
      ['holdout', 30],
    ] as const) {
      const labels = picked[split].map(({ value }) => value.interruption);
      expect(labels.filter(Boolean)).toHaveLength(count);
      expect(labels.filter((label) => !label)).toHaveLength(count);
    }
    const groups = (split: 'development' | 'holdout') =>
      new Set(picked[split].map(({ group }) => group));
    expect([...groups('development')].filter((group) => groups('holdout').has(group))).toEqual([]);
  });

  it('never lets one meeting fill a split: development has two meetings at least', () => {
    const picked = selectOverlaps(pool);
    const meetingsOf = (split: 'development' | 'holdout') =>
      new Set(picked[split].map(({ group }) => group));
    expect(meetingsOf('development').size).toBeGreaterThanOrEqual(2);
    expect(meetingsOf('holdout').size).toBeGreaterThanOrEqual(4);
    const counts = new Map<string, number>();
    for (const split of ['development', 'holdout'] as const) {
      for (const { group, value } of picked[split]) {
        const key = `${split} ${group} ${value.interruption}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    expect(Math.max(...counts.values())).toBeLessThanOrEqual(15);
  });

  it('gives the case the channel files of the two speakers, the window, the label and the tags', () => {
    const overlap = only(overlapsOf([act('A', 0, 40000, 's.%-'), act('B', 12345, 14000, 'fg|s')]));
    const files = new Map([
      [channelPath('M', '0'), 'a'.repeat(64)],
      [channelPath('M', '1'), 'b'.repeat(64)],
    ]);
    const item = icsiCase(overlap, 'holdout', files);
    expect(item.label).toBe(false);
    expect(item.evalCase.id).toBe('icsi-mrda-A0');
    expect(item.output.clips).toEqual({
      assistant: {
        path: 'ami/ICSIsignals/SPH/M/chan0.sph',
        sha256: 'a'.repeat(64),
        startMs: 7345,
        endMs: 14345,
      },
      caller: {
        path: 'ami/ICSIsignals/SPH/M/chan1.sph',
        sha256: 'b'.repeat(64),
        startMs: 7345,
        endMs: 14345,
      },
    });
    expect(item.evalCase.metadata).toMatchObject({
      group: 'M',
      onsetMs: 12345,
      overlappedTag: 's.%-',
      overlappingTag: 'fg|s',
      mapping: 'icsi-mrda-overlap@1',
    });
    expect(() => icsiCase(overlap, 'holdout', new Map())).toThrow('no SHA-256 for');
  });
});

describe('the converter', () => {
  const MEETINGS = ['Bxx001', 'Bxx002', 'Bxx003', 'Bxx004', 'Bxx005'];
  /** Per meeting, 20 interruptions and 20 backchannels between the speakers A and B. */
  const actsOf = (meeting: string, speaker: 'A' | 'B') => {
    const tags: string[] = [];
    for (let index = 0; index < 20; index += 1) {
      const t = index * 30;
      const n = (kind: number) => `${meeting}.${speaker}.dialogueact${index * 10 + kind}`;
      const channel = speaker === 'A' ? 'c0' : 'c1';
      if (speaker === 'A') {
        tags.push(tag(n(1), `${t}`, `${t + 4}`, { type: 's.%-', channel }));
        tags.push(tag(n(2), `${t + 10}`, `${t + 16}`, { type: 's', channel }));
      } else {
        tags.push(tag(n(1), `${t + 2}`, `${t + 3.5}`, { type: 's', channel }));
        tags.push(tag(n(2), `${t + 12}`, `${t + 12.3}`, { type: 'b', channel }));
      }
    }
    return xmlOf(...tags);
  };
  const archive = zipOf([
    { name: 'ICSI/LICENCE.txt', data: 'CC BY 4.0' },
    ...MEETINGS.flatMap((meeting) => [
      { name: `ICSI/DialogueActs/${meeting}.A.dialogue-acts.xml`, data: actsOf(meeting, 'A') },
      { name: `ICSI/DialogueActs/${meeting}.B.dialogue-acts.xml`, data: actsOf(meeting, 'B') },
      { name: `ICSI/Words/${meeting}.A.words.xml`, data: '<words/>' },
    ]),
  ]);
  const pin = { path: ICSI_FILES.annotations.path, sha256: sha256(archive) };
  const audioOf = (path: string) => Buffer.from(`SPHERE-ish bytes of ${path}`);
  const small = { development: 10, holdout: 10 } as const;
  const converter = icsiMrdaConverterFor(pin, small);

  function site(change?: (path: string) => Buffer | undefined) {
    const files = new Map<string, Uint8Array | string>([[sourceUrl(ICSI, pin.path), archive]]);
    for (const meeting of MEETINGS) {
      for (const channel of ['0', '1']) {
        const path = channelPath(meeting, channel);
        files.set(sourceUrl(ICSI, path), change?.(path) ?? audioOf(path));
      }
    }
    return sourceOf(files);
  }

  it('is a committed sample under CC BY 4.0 and credits ICSI in the notice', () => {
    expect(allowsSample(ICSI)).toBe(true);
    const notice = noticeText(converter);
    expect(notice).toContain(
      'License: CC-BY-4.0 (https://groups.inf.ed.ac.uk/ami/icsi/license.shtml)',
    );
    expect(notice).toContain('ICSI Meeting Corpus');
    expect(notice).toContain('Revision: icsi-release-1.0');
  });

  it('reads the archive, downloads only the channels of the selected meetings, and hashes them', async () => {
    await inConversion(async (folders) => {
      const done = await convert(converter, { ...folders, fetch: site() });
      expect(done.sample).toBe('committed');
      expect(done.fixtures[0]?.counts).toEqual({
        development: { true: 10, false: 10 },
        holdout: { true: 10, false: 10 },
      });
      const manifest = JSON.parse(await readFile(done.manifestFile, 'utf8'));
      const files = manifest.datasets[0].files as { path: string; sha256: string }[];
      expect(files.filter((file) => file.path.endsWith('.zip'))).toHaveLength(1);
      expect(files.filter((file) => file.path.endsWith('.sph'))).toHaveLength(4);
      const fixture = JSON.parse(await readFile(done.fixtures[0]?.file ?? '', 'utf8'));
      const meetings = new Set<string>();
      for (const item of fixture.cases) {
        meetings.add(item.evalCase.metadata.group);
        for (const clip of Object.values(item.output.clips) as { path: string; sha256: string }[]) {
          expect(clip.sha256).toBe(sha256(audioOf(clip.path)));
          expect(files.find((file) => file.path === clip.path)?.sha256).toBe(clip.sha256);
        }
      }
      expect(meetings.size).toBe(2);
      expect(manifest.fixtures[0].rules.meetings).toBe(5);
      expect(manifest.fixtures[0].rules.eligible).toEqual({ pass: 100, fail: 100 });
      expect(manifest.fixtures[0].rules.selectedMeetings.development).toHaveLength(1);
    });
  });

  it('rebuilds the same bytes, and refuses a channel that changed on the site', async () => {
    await inConversion(async (folders) => {
      const first = await convert(converter, { ...folders, fetch: site() });
      await expect(
        convert(converter, { ...folders, fetch: site(), check: true }),
      ).resolves.toBeDefined();
      const fixture = JSON.parse(await readFile(first.fixtures[0]?.file ?? '', 'utf8'));
      const changed = fixture.cases[0].output.clips.caller.path as string;
      await inConversion(async (other) => {
        const fetch = site((path) => (path === changed ? Buffer.from('other audio') : undefined));
        await expect(
          convert(converter, { ...folders, cache: other.cache, fetch, check: true }),
        ).rejects.toThrow('differs from the rebuilt bytes');
      });
    });
  });

  it('refuses an annotation archive with other bytes than the pinned ones', async () => {
    await inConversion(async (folders) => {
      const files = new Map<string, Uint8Array | string>([
        [sourceUrl(ICSI, pin.path), zipOf([{ name: 'ICSI/other.txt', data: 'x' }])],
      ]);
      await expect(convert(converter, { ...folders, fetch: sourceOf(files) })).rejects.toThrow(
        'not the pinned',
      );
    });
  });

  it('refuses a sample that someone edited', async () => {
    await inConversion(async (folders) => {
      const done = await convert(converter, { ...folders, fetch: site() });
      const file = done.fixtures[0]?.file ?? '';
      await writeFile(file, `${await readFile(file, 'utf8')} `);
      await expect(convert(converter, { ...folders, fetch: site(), check: true })).rejects.toThrow(
        'differs from the rebuilt bytes',
      );
    });
  });
});
