// The modules that the audio sets share: the ZIP reader, the parallel reader, and the check of an
// audio fixture. Made-up data only: no download, no dataset, no model call.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import {
  AUDIO_RECIPES,
  type AudioCase,
  type AudioFixture,
  type AudioRecipe,
  audioRecipeOf,
  checkAudioFixture,
} from '../../real/shared/audio.ts';
import { textFields } from '../../real/shared/fixture.ts';
import { digestOf } from '../../real/shared/hash.ts';
import { inParallel } from '../../real/shared/pool.ts';
import { openZip } from '../../real/shared/zip.ts';
import { RECIPES } from '../../recipes.ts';
import { sha256, zipOf } from './audio-support.ts';

async function zipFile<T>(bytes: Buffer, use: (file: string) => Promise<T>): Promise<T> {
  const folder = await mkdtemp(join(tmpdir(), 'trialkit-zip-'));
  try {
    const file = join(folder, 'test.zip');
    await writeFile(file, bytes);
    return await use(file);
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

describe('the ZIP reader', () => {
  const entries = [
    { name: 'folder/', data: '', stored: true },
    { name: 'folder/stored.txt', data: 'stored text', stored: true },
    { name: 'folder/deflated.txt', data: 'deflated text '.repeat(50) },
    { name: 'ünï.txt', data: 'a name in UTF-8' },
  ];

  it('lists the members in the order of the central directory and reads stored and deflated ones', async () => {
    await zipFile(zipOf(entries), async (file) => {
      const zip = await openZip(file);
      expect(zip.names).toEqual(entries.map(({ name }) => name));
      expect(zip.read('folder/stored.txt').toString()).toBe('stored text');
      expect(zip.read('folder/deflated.txt').toString()).toBe('deflated text '.repeat(50));
      expect(zip.read('ünï.txt').toString()).toBe('a name in UTF-8');
      expect(zip.read('folder/').length).toBe(0);
    });
  });

  it('finds the end of the directory behind a comment', async () => {
    await zipFile(zipOf(entries, 'a comment of the archive'), async (file) => {
      expect((await openZip(file)).names).toHaveLength(4);
    });
  });

  it('refuses a member that is not there', async () => {
    await zipFile(zipOf(entries), async (file) => {
      const zip = await openZip(file);
      expect(() => zip.read('missing.txt')).toThrow('has no member "missing.txt"');
    });
  });

  it('refuses a member whose bytes changed, by its CRC-32 and size', async () => {
    const bytes = zipOf([{ name: 'a.txt', data: 'aaaa bbbb', stored: true }]);
    bytes.write('aaaa bbbc', bytes.indexOf('aaaa bbbb'));
    await zipFile(bytes, async (file) => {
      const zip = await openZip(file);
      expect(() => zip.read('a.txt')).toThrow('does not match its recorded size and CRC-32');
    });
  });

  it('refuses text that is no archive, and a method that it cannot read', async () => {
    await zipFile(Buffer.from('not a zip archive at all'), async (file) => {
      await expect(openZip(file)).rejects.toThrow('it is no ZIP archive');
    });
    const bytes = zipOf([{ name: 'a.txt', data: 'abc', stored: true }]);
    // The method of an entry of the central directory is at offset 10 of the entry.
    bytes.writeUInt16LE(12, bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 10);
    await zipFile(bytes, async (file) => {
      const zip = await openZip(file);
      expect(() => zip.read('a.txt')).toThrow('uses the compression method 12, not 0 or 8');
    });
  });

  it('refuses a ZIP64 archive instead of reading it wrong', async () => {
    const bytes = zipOf([{ name: 'a.txt', data: 'abc' }]);
    bytes.writeUInt16LE(0xffff, bytes.length - 22 + 10);
    await zipFile(bytes, async (file) => {
      await expect(openZip(file)).rejects.toThrow('ZIP64');
    });
  });
});

describe('inParallel', () => {
  it('returns the results in the order of the items and never runs more than the limit at once', async () => {
    let running = 0;
    let most = 0;
    const results = await inParallel([5, 4, 3, 2, 1, 0], 2, async (item) => {
      running += 1;
      most = Math.max(most, running);
      for (let turn = 0; turn < item; turn += 1) await nextTurn();
      running -= 1;
      return item * 10;
    });
    expect(results).toEqual([50, 40, 30, 20, 10, 0]);
    expect(most).toBe(2);
  });

  it('starts no more work after a failure, and rejects with that error', async () => {
    const started: number[] = [];
    await expect(
      inParallel([0, 1, 2, 3, 4, 5], 1, async (item) => {
        started.push(item);
        if (item === 2) throw new Error('boom');
        return item;
      }),
    ).rejects.toThrow('boom');
    expect(started).toEqual([0, 1, 2]);
  });

  it('refuses a limit that is no whole number of at least 1', async () => {
    await expect(inParallel([1], 0, async (item) => item)).rejects.toThrow(RangeError);
    await expect(inParallel([1], 1.5, async (item) => item)).rejects.toThrow(
      'limit must be an integer of at least 1',
    );
  });

  it('handles no item', async () => {
    expect(await inParallel([], 3, async (item) => item)).toEqual([]);
  });
});

const HASH = 'a'.repeat(64);
/** A case or a fixture as the JSON of a file has it: the check must refuse any shape. */
type Json = Record<string, unknown>;

function rawCase(recipe: string, split: 'development' | 'holdout', index: number): Json {
  const spec = audioRecipeOf(recipe);
  if (spec === undefined) throw new Error(`no audio recipe ${recipe}`);
  const clips = Object.fromEntries(
    spec.clips.map((name) => [name, { path: `audio/${split}-${index}-${name}.wav`, sha256: HASH }]),
  );
  return {
    evalCase: {
      id: `${split}-${index}`,
      input: { item: `item ${index}` },
      ...(spec.reference && { expected: `what was said in ${index}` }),
      metadata: {
        dataset: 'example',
        revision: 'a'.repeat(40),
        license: 'CC-BY-4.0',
        attribution: 'Example authors',
        group: `${split}-${index % 6}`,
        mapping: 'example@1',
      },
    },
    output: { clips },
    label: index % 2 === 0,
    rationale: 'Invented for a test.',
    split,
  };
}

/** The object at a dotted path of a case. Each step names an object that the test made. */
const objectAt = (item: Json, path: string): Json =>
  path === '' ? item : path.split('.').reduce((object, step) => object[step] as Json, item);

const put = (item: Json, path: string, value: unknown) => {
  const dot = path.lastIndexOf('.');
  objectAt(item, path.slice(0, Math.max(dot, 0)))[path.slice(dot + 1)] = value;
};
const drop = (item: Json, path: string) => {
  const dot = path.lastIndexOf('.');
  delete objectAt(item, path.slice(0, Math.max(dot, 0)))[path.slice(dot + 1)];
};

function fixtureOf(recipe: string, change?: (cases: Json[]) => void): AudioFixture {
  const cases = (['development', 'holdout'] as const).flatMap((split) =>
    Array.from({ length: 24 }, (_, index) => rawCase(recipe, split, index)),
  );
  change?.(cases);
  // The check reads JSON of any shape and says what is wrong: the types do not hold for a mutation.
  return { id: recipe, rubric: 'A rubric.', real: true, cases } as unknown as AudioFixture;
}

describe('checkAudioFixture', () => {
  it.each(Object.keys(AUDIO_RECIPES))('accepts a valid %s fixture', (recipe) => {
    expect(() => checkAudioFixture(fixtureOf(recipe))).not.toThrow();
  });

  it('names the audio recipes by their scorers and knows no text recipe', () => {
    expect(Object.keys(AUDIO_RECIPES)).toEqual([
      'speech-intelligibility',
      'turn-taking-naturalness',
      'voice-consistency',
    ]);
    expect(audioRecipeOf('faithfulness')).toBeUndefined();
    // A name from the prototype is no recipe.
    expect(audioRecipeOf('constructor')).toBeUndefined();
    expect(() =>
      checkAudioFixture({ ...fixtureOf('voice-consistency'), id: 'faithfulness' }),
    ).toThrow('Unknown audio recipe id: "faithfulness"');
  });

  it('refuses an id that names an audio recipe and a text recipe', () => {
    const registry = AUDIO_RECIPES as Record<string, AudioRecipe>;
    registry['faithfulness'] = AUDIO_RECIPES['voice-consistency'] as AudioRecipe;
    try {
      expect(RECIPES.some(({ id }) => id === 'faithfulness')).toBe(true);
      expect(() => audioRecipeOf('faithfulness')).toThrow(
        'The recipe id "faithfulness" names an audio recipe and a text recipe',
      );
    } finally {
      delete registry['faithfulness'];
    }
  });

  it('refuses a fixture without the marker real', () => {
    const open: Json = { ...fixtureOf('voice-consistency') };
    delete open['real'];
    expect(() => checkAudioFixture(open as unknown as AudioFixture)).toThrow(
      'voice-consistency: real must be true, got absent',
    );
  });

  const MIX = { noise: { path: 'noise.wav', sha256: HASH }, levelDb: 66, snrDb: 2, sha256: HASH };
  /** The first case with a clip whose mix has the fields of `change` replaced. */
  const withMix = (change: Record<string, unknown>) => (cases: Json[]) =>
    put(cases[0] as Json, 'output.clips.agent', {
      path: 'a.wav',
      sha256: HASH,
      mix: { ...MIX, ...change },
    });

  const refusals: [string, string, (cases: Json[]) => void, string][] = [
    [
      'speech-intelligibility',
      'a split with too few cases',
      (cases) => void cases.splice(24, 5),
      'speech-intelligibility: expected at least 20 holdout cases, got 19',
    ],
    [
      'speech-intelligibility',
      'a split with one label',
      (cases) => {
        for (const item of cases.slice(0, 24)) item['label'] = true;
      },
      'the development cases need at least two different human labels',
    ],
    [
      'voice-consistency',
      'a label that is no boolean',
      (cases) => put(cases[3] as Json, 'label', 'same'),
      'voice-consistency: development-3 needs a boolean label',
    ],
    [
      'voice-consistency',
      'a blank rationale',
      (cases) => put(cases[0] as Json, 'rationale', '  '),
      'development-0 rationale must be a nonblank string',
    ],
    [
      'voice-consistency',
      'spans',
      (cases) => put(cases[0] as Json, 'spans', []),
      'development-0 has spans, which an audio case never has',
    ],
    [
      'voice-consistency',
      'an input that holds more than strings',
      (cases) => put(cases[0] as Json, 'evalCase.input', { count: 3 }),
      'development-0 input must be an object of nonblank strings',
    ],
    [
      'speech-intelligibility',
      'a reference with no word',
      (cases) => put(cases[0] as Json, 'evalCase.expected', '... !'),
      'development-0 expected must be a text with a word',
    ],
    [
      'speech-intelligibility',
      'a missing reference',
      (cases) => drop(cases[0] as Json, 'evalCase.expected'),
      'development-0 expected must be a text with a word',
    ],
    [
      'turn-taking-naturalness',
      'a reference that the recipe never reads',
      (cases) => put(cases[0] as Json, 'evalCase.expected', 'a text'),
      'development-0 has an expected value, which this recipe never reads',
    ],
    [
      'turn-taking-naturalness',
      'clips in the wrong order',
      (cases) => {
        const { assistant, caller } = objectAt(cases[0] as Json, 'output.clips');
        put(cases[0] as Json, 'output.clips', { caller, assistant });
      },
      'output.clips must have the clips ["assistant","caller"] in this order, got ["caller","assistant"]',
    ],
    [
      'speech-intelligibility',
      'an extra clip',
      (cases) => put(cases[0] as Json, 'output.clips.caller', { path: 'a.wav', sha256: HASH }),
      'output.clips must have the clips ["agent"] in this order, got ["agent","caller"]',
    ],
    [
      'speech-intelligibility',
      'no clips',
      (cases) => drop(cases[0] as Json, 'output.clips'),
      'output.clips must be an object',
    ],
    [
      'speech-intelligibility',
      'a path that leaves the source',
      (cases) => put(cases[0] as Json, 'output.clips.agent', { path: '../x.wav', sha256: HASH }),
      'output.clips.agent path must be a relative file path, got "../x.wav"',
    ],
    [
      'speech-intelligibility',
      'a member that is no relative path',
      (cases) =>
        put(cases[0] as Json, 'output.clips.agent', {
          path: 'a.zip',
          member: '/a.wav',
          sha256: HASH,
        }),
      'output.clips.agent member must be a relative file path, got "/a.wav"',
    ],
    [
      'speech-intelligibility',
      'a hash in capitals',
      (cases) =>
        put(cases[0] as Json, 'output.clips.agent', { path: 'a.wav', sha256: HASH.toUpperCase() }),
      'output.clips.agent sha256 must be 64 lowercase hexadecimal characters',
    ],
    [
      'speech-intelligibility',
      'a mix that is no object',
      (cases) =>
        put(cases[0] as Json, 'output.clips.agent', { path: 'a.wav', sha256: HASH, mix: 'noise' }),
      'output.clips.agent mix must be an object',
    ],
    [
      'speech-intelligibility',
      'a mix without noise',
      withMix({ noise: undefined }),
      'output.clips.agent mix noise must be an object',
    ],
    [
      'speech-intelligibility',
      'a noise path that leaves the source',
      withMix({ noise: { path: '../n.wav', sha256: HASH } }),
      'output.clips.agent mix noise.path must be a relative file path, got "../n.wav"',
    ],
    [
      'speech-intelligibility',
      'a noise hash in capitals',
      withMix({ noise: { path: 'n.wav', sha256: HASH.toUpperCase() } }),
      'output.clips.agent mix noise.sha256 must be 64 lowercase hexadecimal characters',
    ],
    [
      'speech-intelligibility',
      'a key that a noise never has',
      withMix({ noise: { path: 'n.wav', sha256: HASH, bytes: 4 } }),
      'output.clips.agent mix has the unknown keys ["bytes"]',
    ],
    [
      'speech-intelligibility',
      'a key that a mix never has',
      withMix({ gain: 1 }),
      'output.clips.agent mix has the unknown keys ["gain"]',
    ],
    [
      'speech-intelligibility',
      'a level that is no number',
      withMix({ levelDb: '66' }),
      'output.clips.agent mix levelDb must be a finite number, got "66"',
    ],
    [
      'speech-intelligibility',
      'a level that is not finite',
      withMix({ levelDb: Number.NaN }),
      'output.clips.agent mix levelDb must be a finite number, got',
    ],
    [
      'speech-intelligibility',
      'a signal-to-noise ratio that is no number',
      withMix({ snrDb: '2' }),
      'output.clips.agent mix snrDb must be a finite number or null, got "2"',
    ],
    [
      'speech-intelligibility',
      'a missing signal-to-noise ratio',
      withMix({ snrDb: undefined }),
      'output.clips.agent mix snrDb must be a finite number or null, got undefined',
    ],
    [
      'speech-intelligibility',
      'a mix hash in capitals',
      withMix({ sha256: HASH.toUpperCase() }),
      'output.clips.agent mix sha256 must be 64 lowercase hexadecimal characters',
    ],
    [
      'turn-taking-naturalness',
      'a window with only a start',
      (cases) =>
        put(cases[0] as Json, 'output.clips.caller', { path: 'a.sph', sha256: HASH, startMs: 0 }),
      'output.clips.caller startMs and endMs must be whole numbers with 0 <= startMs < endMs, got 0 and undefined',
    ],
    [
      'turn-taking-naturalness',
      'a window that ends where it starts',
      (cases) =>
        put(cases[0] as Json, 'output.clips.caller', {
          path: 'a.sph',
          sha256: HASH,
          startMs: 5,
          endMs: 5,
        }),
      'output.clips.caller startMs and endMs must be whole numbers',
    ],
    [
      'turn-taking-naturalness',
      'a window of more than a minute',
      (cases) =>
        put(cases[0] as Json, 'output.clips.caller', {
          path: 'a.sph',
          sha256: HASH,
          startMs: 0,
          endMs: 60_001,
        }),
      'output.clips.caller the window of a clip is at most 60000 ms, got 60001',
    ],
    [
      'turn-taking-naturalness',
      'a key that a clip never has',
      (cases) =>
        put(cases[0] as Json, 'output.clips.caller', { path: 'a.sph', sha256: HASH, bytes: 4 }),
      'output.clips.caller has the unknown keys ["bytes"]',
    ],
    [
      'voice-consistency',
      'a case id that two cases use',
      (cases) => put(cases[1] as Json, 'evalCase.id', 'development-0'),
      'voice-consistency: the case id "development-0" is used twice',
    ],
    [
      'voice-consistency',
      'a group in both splits',
      (cases) => put(cases[24] as Json, 'evalCase.metadata.group', 'development-0'),
      'group "development-0" of dataset "example" is in both splits (cases development-0 and holdout-0)',
    ],
    [
      'voice-consistency',
      'a case without provenance',
      (cases) => drop(cases[0] as Json, 'evalCase.metadata'),
      'development-0 metadata must be an object',
    ],
    [
      'voice-consistency',
      'a case with a missing credit',
      (cases) => put(cases[0] as Json, 'evalCase.metadata.attribution', ' '),
      'development-0 metadata.attribution must be a nonblank string',
    ],
  ];

  it.each(refusals)('refuses (%s) %s', (recipe, _what, change, message) => {
    expect(() => checkAudioFixture(fixtureOf(recipe, change))).toThrow(message);
  });

  it.each([2, -4, null])('accepts a mix at the signal-to-noise ratio %s', (snrDb) => {
    expect(() =>
      checkAudioFixture(fixtureOf('speech-intelligibility', withMix({ snrDb }))),
    ).not.toThrow();
  });
});

describe('the fields of a case in the manifest', () => {
  const caseOf = (change?: (item: Json) => void) => {
    const item = rawCase('speech-intelligibility', 'development', 0);
    change?.(item);
    // The test made the case in the shape of an AudioCase.
    return item as unknown as AudioCase;
  };

  it('hashes each text, and copies a SHA-256 of a clip as it is', () => {
    const fields = textFields(caseOf());
    expect(fields['output.clips.agent.sha256']).toBe(HASH);
    expect(fields['expected']).toBe(sha256('what was said in 0'));
    expect(fields['output.clips.agent.path']).toBe(sha256('audio/development-0-agent.wav'));
  });

  it('hashes a text at another key even when it looks like a hash, and a bad hash at a hash key', () => {
    const fields = textFields(
      caseOf((item) => {
        put(item, 'evalCase.input', { sha: HASH });
        put(item, 'output.clips.agent.sha256', 'not a hash');
      }),
    );
    expect(fields['input.sha']).toBe(sha256(HASH));
    expect(fields['output.clips.agent.sha256']).toBe(sha256('not a hash'));
  });
});

describe('the digest of a list of files', () => {
  const first = { path: 'data/a.json', sha256: 'a'.repeat(64) };
  const second = { path: 'data/b.json', sha256: 'b'.repeat(64) };

  it('is the SHA-256 of the lines "<sha256>  <path>", in the order of the paths', () => {
    const lines = `${first.sha256}  ${first.path}\n${second.sha256}  ${second.path}\n`;
    expect(digestOf([first, second])).toBe(sha256(lines));
    expect(digestOf([second, first])).toBe(sha256(lines));
  });

  it.each([
    ['a changed hash', [first, { ...second, sha256: 'c'.repeat(64) }]],
    ['a changed path', [first, { ...second, path: 'data/c.json' }]],
    ['a missing file', [first]],
  ])('changes with %s', (_, files) => {
    expect(digestOf(files)).not.toBe(digestOf([first, second]));
  });
});
