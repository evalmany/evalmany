// The Harper Valley Bank converter: the reference of a call, the calls that it leaves out, the
// selection by agent, and the files of a conversion of a made-up repository. No download, no
// dataset, no model call.
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  CALL_IDS,
  type Call,
  dropReason,
  HARPER_VALLEY,
  harperValleyCase,
  harperValleyConverterFor,
  parseMeta,
  parseSegments,
  readCalls,
  referenceOf,
  selectCalls,
} from '../../real/harper-valley.ts';
import { convert } from '../../real/shared/convert.ts';
import { allowsSample } from '../../real/shared/dataset.ts';
import { sourceUrl } from '../../real/shared/download.ts';
import { digestOf } from '../../real/shared/hash.ts';
import { noticeText } from '../../real/shared/manifest.ts';
import { inConversion, sha256, sourceOf } from './audio-support.ts';

const metaText = (
  sid: string,
  more: { rating?: number; agent?: number; session?: string; tasks?: unknown } = {},
) =>
  JSON.stringify({
    sid,
    agent: { speaker_id: more.agent ?? 1 },
    caller: { speaker_id: 2 },
    labels: { agent_mos: more.rating ?? 5, caller_mos: 5, lhvb_script: 5 },
    session: more.session ?? 'Little Harper Valley 1',
    tasks: more.tasks ?? [{ task_type: 'get branch hours' }],
  });

type Row = readonly [role: string, channel: number, text: string];
const transcriptText = (rows: readonly Row[]) =>
  JSON.stringify(
    rows.map(([role, channel, text], at) => ({
      index: at + 1,
      speaker_role: role,
      channel_index: channel,
      human_transcript: text,
    })),
  );
const segmentsOf = (rows: readonly Row[]) => parseSegments(transcriptText(rows), 'sid');

const CLEAN: readonly Row[] = [
  ['agent', 2, 'hello this is harper valley'],
  ['caller', 1, 'hi i need my balance'],
  ['agent', 2, '[noise] your balance is ten dollars'],
];

describe('the files of a call', () => {
  it('lists the 1,446 calls of the release once each, in order', () => {
    expect(CALL_IDS).toHaveLength(1446);
    expect(new Set(CALL_IDS).size).toBe(1446);
    expect(CALL_IDS.every((sid) => /^[0-9a-f]{16}$/.test(sid))).toBe(true);
    expect([...CALL_IDS].sort()).toEqual([...CALL_IDS]);
  });

  it('reads the rating, the agent, the session and the task', () => {
    expect(parseMeta(metaText('abc', { rating: 3, agent: 40, session: 'S2' }), 'abc')).toEqual({
      sid: 'abc',
      agent: 40,
      session: 'S2',
      task: 'get branch hours',
      rating: 3,
    });
  });

  it('refuses a file of another call, a rating of the release that cannot exist, and a call without a task', () => {
    expect(() => parseMeta(metaText('other'), 'abc')).toThrow('has the sid "other", not abc');
    expect(() => parseMeta(metaText('abc', { rating: 2 }), 'abc')).toThrow(
      'labels.agent_mos must be 3, 4 or 5, got 2',
    );
    expect(() => parseMeta(metaText('abc', { tasks: [] }), 'abc')).toThrow('tasks[0]');
    expect(() => parseMeta('{', 'abc')).toThrow(SyntaxError);
  });

  it('puts the segments of a transcript in the order of their index', () => {
    const text = JSON.stringify([
      { index: 2, speaker_role: 'caller', channel_index: 1, human_transcript: 'second' },
      { index: 1, speaker_role: 'agent', channel_index: 2, human_transcript: 'first' },
    ]);
    expect(parseSegments(text, 'abc').map(({ text: said }) => said)).toEqual(['first', 'second']);
  });

  it('refuses a transcript that is no list of segments with a text', () => {
    expect(() => parseSegments('{}', 'abc')).toThrow('must be an array');
    const text = JSON.stringify([
      { index: 1, speaker_role: 'agent', channel_index: 2, human_transcript: null },
    ]);
    expect(() => parseSegments(text, 'abc')).toThrow('human_transcript must be a string, got null');
  });
});

describe('the reference of a call', () => {
  it('is what the agent said, in order, without tags of sounds and word fragments', () => {
    expect(
      referenceOf(
        segmentsOf([
          ['agent', 2, 'pass~ password  [laughter] please'],
          ['caller', 1, 'my caller words'],
          ['agent', 2, '[noise]'],
          ['agent', 2, ' thank you '],
        ]),
      ),
    ).toBe('password please thank you');
  });

  it('is empty when the agent said nothing that a word can show', () => {
    expect(referenceOf(segmentsOf([['agent', 2, '[noise]']]))).toBe('');
    expect(
      dropReason(
        segmentsOf([
          ['agent', 2, '[noise]'],
          ['caller', 1, 'hi'],
        ]),
      ),
    ).toBe('empty');
  });
});

describe('the calls that the converter leaves out', () => {
  it('keeps a call with every segment on its channel and no unknown word', () => {
    expect(dropReason(segmentsOf(CLEAN))).toBeUndefined();
  });

  it.each([
    ['an agent segment on the caller channel', ['agent', 1, 'hello there'] as Row],
    ['a caller segment on the agent channel', ['caller', 2, 'hello there'] as Row],
  ])('leaves out a call with %s, because the agent file may not hold it', (_what, row) => {
    expect(dropReason(segmentsOf([...CLEAN, row]))).toBe('channel');
  });

  it.each(['<unk>', '[unintelligible]'])(
    'leaves out a call whose agent said %s: the reference would miss that word',
    (tag) => {
      expect(dropReason(segmentsOf([...CLEAN, ['agent', 2, `i said ${tag} today`]]))).toBe(
        'unknown',
      );
    },
  );

  it('does not mind an unknown word of the caller', () => {
    expect(dropReason(segmentsOf([...CLEAN, ['caller', 1, 'it was <unk> today']]))).toBeUndefined();
  });

  it('counts each call once, at its first reason, and reads no transcript of a call rated 4', () => {
    const rows: Record<string, readonly Row[]> = {
      good: CLEAN,
      onchannel: [...CLEAN, ['agent', 1, 'late']],
      both: [...CLEAN, ['agent', 1, 'late <unk>']],
      unk: [...CLEAN, ['agent', 2, '<unk>']],
      quiet: [['agent', 2, '[noise]']],
    };
    const metas = [
      parseMeta(metaText('good', { rating: 5 }), 'good'),
      parseMeta(metaText('onchannel', { rating: 3 }), 'onchannel'),
      parseMeta(metaText('both', { rating: 3 }), 'both'),
      parseMeta(metaText('unk', { rating: 5 }), 'unk'),
      parseMeta(metaText('quiet', { rating: 5 }), 'quiet'),
      parseMeta(metaText('middle', { rating: 4 }), 'middle'),
    ];
    const read: string[] = [];
    const { calls, dropped } = readCalls(metas, (sid) => {
      read.push(sid);
      return segmentsOf(rows[sid] ?? []);
    });
    expect(dropped).toEqual({ rating: 1, channel: 2, unknown: 1, empty: 1 });
    expect(read).not.toContain('middle');
    expect(calls.map(({ sid, rating, words }) => [sid, rating, words])).toEqual([['good', 5, 10]]);
  });
});

describe('the selection', () => {
  /** 60 agents with 12 passing and 3 failing calls each. */
  const pool: Call[] = Array.from({ length: 60 * 15 }, (_, index) => ({
    sid: `call-${index}`,
    agent: Math.floor(index / 15),
    session: `session ${index % 3}`,
    task: 'get branch hours',
    rating: index % 15 < 3 ? 3 : 5,
    reference: 'hello there',
    words: 2,
  }));

  it('takes 30 development and 80 holdout calls of each label, with at most 10 of one agent and label in a split', () => {
    const picked = selectCalls(pool);
    for (const [split, count] of [
      ['development', 30],
      ['holdout', 80],
    ] as const) {
      for (const rating of [5, 3]) {
        const own = picked[split].filter(({ value }) => value.rating === rating);
        expect(own).toHaveLength(count);
        const perAgent = Map.groupBy(own, ({ value }) => value.agent);
        expect(
          Math.max(...[...perAgent.values()].map((items) => items.length)),
        ).toBeLessThanOrEqual(10);
      }
    }
  });

  it('keeps an agent in one split and gives the same calls for the same pool in any order', () => {
    const picked = selectCalls(pool);
    const agents = (split: 'development' | 'holdout') =>
      new Set(picked[split].map(({ value }) => value.agent));
    expect([...agents('development')].filter((agent) => agents('holdout').has(agent))).toEqual([]);
    const reversed = selectCalls([...pool].reverse());
    expect(reversed.development.map(({ id }) => id)).toEqual(
      picked.development.map(({ id }) => id),
    );
    expect(reversed.holdout.map(({ id }) => id)).toEqual(picked.holdout.map(({ id }) => id));
  });

  it('stops when the calls of a label cannot fill a split', () => {
    const fewFails = pool.filter(({ rating, agent }) => rating === 5 || agent < 5);
    expect(() => selectCalls(fewFails)).toThrow('cannot take');
  });
});

describe('the case of a call', () => {
  const call: Call = {
    sid: 'abc',
    agent: 40,
    session: 'Little Harper Valley 2',
    task: 'pay bill',
    rating: 3,
    reference: 'your bill is paid',
    words: 4,
  };
  const clip = { path: 'data/audio/agent/abc.wav', sha256: 'b'.repeat(64) };

  it('has the agent channel, the reference, the rating as a label and the agent as its group', () => {
    const item = harperValleyCase(call, 'holdout', clip);
    expect(item.label).toBe(false);
    expect(harperValleyCase({ ...call, rating: 5 }, 'holdout', clip).label).toBe(true);
    expect(item.evalCase.id).toBe('harper-valley-abc');
    expect(item.evalCase.expected).toBe('your bill is paid');
    expect(item.output).toEqual({ clips: { agent: clip } });
    expect(item.evalCase.metadata).toMatchObject({
      dataset: 'harper-valley',
      group: 'agent-40',
      mapping: 'harper-valley-intelligibility@1',
      session: 'Little Harper Valley 2',
      agentMos: 3,
    });
    expect(item.split).toBe('holdout');
  });
});

describe('the converter', () => {
  const HOW_MANY = 140;
  const sids = Array.from({ length: HOW_MANY }, (_, index) => index.toString(16).padStart(16, '0'));
  // Two in five calls fail, two pass and one is rated 4.
  const ratingOf = (index: number) => [3, 5, 4, 5, 3][index % 5] as number;
  // Every 23rd call has an agent segment on the caller channel and every 20th an unknown word.
  const onChannel = (index: number) => index % 23 !== 5;
  const known = (index: number) => index % 20 !== 7;
  const transcriptOf = (index: number): Row[] => [
    ['agent', 2, 'hello this is harper valley'],
    ['caller', 1, 'hi'],
    ['agent', 2, known(index) ? 'it is ten dollars' : 'the <unk> is ten'],
    ...(onChannel(index) ? [] : [['agent', 1, 'late'] as Row]),
  ];
  const audioOf = (sid: string) => Buffer.from(`RIFF a recording of ${sid}`);

  /** The files of the made-up repository by path. */
  function repositoryFiles(change?: (path: string) => Buffer | undefined) {
    const files = new Map<string, Uint8Array | string>();
    for (const [index, sid] of sids.entries()) {
      const set = (path: string, body: Uint8Array | string) =>
        files.set(path, change?.(path) ?? body);
      set(
        `data/metadata/${sid}.json`,
        metaText(sid, { rating: ratingOf(index), agent: index % 14 }),
      );
      set(`data/transcript/${sid}.json`, transcriptText(transcriptOf(index)));
      set(`data/audio/agent/${sid}.wav`, audioOf(sid));
    }
    return files;
  }

  function repository(change?: (path: string) => Buffer | undefined) {
    const served = [...repositoryFiles(change)].map(
      ([path, body]) => [sourceUrl(HARPER_VALLEY, path), body] as const,
    );
    return sourceOf(new Map(served));
  }

  // The converter reads the metadata of every call and the transcript of each call not rated 4.
  const base = repositoryFiles();
  const json = sids.flatMap((sid, index) => [
    `data/metadata/${sid}.json`,
    ...(ratingOf(index) === 4 ? [] : [`data/transcript/${sid}.json`]),
  ]);
  const pinned = digestOf(json.map((path) => ({ path, sha256: sha256(base.get(path) ?? '') })));

  const small = { development: 10, holdout: 10 } as const;
  const converter = harperValleyConverterFor(sids, small, pinned);

  it('is a committed sample under CC BY 4.0, and credits the authors in the notice', () => {
    expect(allowsSample(HARPER_VALLEY)).toBe(true);
    const notice = noticeText(converter);
    expect(notice).toContain('License: CC-BY-4.0');
    expect(notice).toContain('HarperValleyBank');
    expect(notice).toContain(HARPER_VALLEY.revision);
  });

  it('reads only what it needs, and hashes the recordings of the cases', async () => {
    await inConversion(async (folders) => {
      const done = await convert(converter, { ...folders, fetch: repository() });
      expect(done.sample).toBe('committed');
      expect(done.fixtures[0]?.counts).toEqual({
        development: { true: 10, false: 10 },
        holdout: { true: 10, false: 10 },
      });
      const manifest = JSON.parse(await readFile(done.manifestFile, 'utf8'));
      const files = manifest.datasets[0].files as { path: string; sha256: string }[];
      const paths = files.map((file) => file.path);
      const ofKind = (kind: string) => paths.filter((path) => path.startsWith(`data/${kind}/`));
      expect(ofKind('metadata')).toHaveLength(HOW_MANY);
      expect(ofKind('transcript')).toHaveLength(sids.filter((_, i) => ratingOf(i) !== 4).length);
      expect(ofKind('audio/agent')).toHaveLength(40);
      const fixture = JSON.parse(await readFile(done.fixtures[0]?.file ?? '', 'utf8'));
      for (const item of fixture.cases) {
        const { path, sha256: hash } = item.output.clips.agent;
        const sid = item.evalCase.input.call as string;
        expect(path).toBe(`data/audio/agent/${sid}.wav`);
        expect(hash).toBe(sha256(audioOf(sid)));
        expect(files.find((file) => file.path === path)?.sha256).toBe(hash);
      }
    });
  });

  it('counts the calls that it left out for each reason', async () => {
    await inConversion(async (folders) => {
      const done = await convert(converter, { ...folders, fetch: repository() });
      const manifest = JSON.parse(await readFile(done.manifestFile, 'utf8'));
      const expected = { rating: 0, channel: 0, unknown: 0, empty: 0 };
      for (const index of sids.keys()) {
        if (ratingOf(index) === 4) expected.rating += 1;
        else if (!onChannel(index)) expected.channel += 1;
        else if (!known(index)) expected.unknown += 1;
      }
      expect(manifest.fixtures[0].rules.dropped).toEqual(expected);
      expect(manifest.fixtures[0].rules.population).toBe(HOW_MANY);
    });
  });

  it.each([
    ['a metadata file', 'metadata', 3],
    ['a transcript', 'transcript', 4],
  ] as const)(
    'refuses %s with other bytes, by the digest of the JSON files',
    async (_, kind, index) => {
      await inConversion(async (folders) => {
        const sid = sids[index] as string;
        const other =
          kind === 'metadata'
            ? metaText(sid, { rating: ratingOf(index), agent: 99 })
            : transcriptText([['agent', 2, 'hello there']]);
        const fetch = repository((path) =>
          path === `data/${kind}/${sid}.json` ? Buffer.from(other) : undefined,
        );
        await expect(convert(converter, { ...folders, fetch })).rejects.toThrow(
          'the JSON files have the digest',
        );
      });
    },
  );

  it('rebuilds the same bytes, and refuses a recording that changed upstream', async () => {
    await inConversion(async (folders) => {
      const first = await convert(converter, { ...folders, fetch: repository() });
      await expect(
        convert(converter, { ...folders, fetch: repository(), check: true }),
      ).resolves.toBeDefined();
      const fixture = JSON.parse(await readFile(first.fixtures[0]?.file ?? '', 'utf8'));
      const changed = fixture.cases[0].output.clips.agent.path as string;
      await inConversion(async (other) => {
        const fetch = repository((path) =>
          path === changed ? Buffer.from('other audio') : undefined,
        );
        await expect(
          convert(converter, { ...folders, cache: other.cache, fetch, check: true }),
        ).rejects.toThrow('differs from the rebuilt bytes');
      });
    });
  });

  it('stops with the missing file when the source lacks a call', async () => {
    await inConversion(async (folders) => {
      const files = new Map<string, Uint8Array | string>();
      await expect(convert(converter, { ...folders, fetch: sourceOf(files) })).rejects.toThrow(
        'answered 404',
      );
    });
  });
});
