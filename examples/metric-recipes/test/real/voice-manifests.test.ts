// The committed manifests of the voice sets, and the numbers of the spec and of the README that come
// from them. A manifest holds counts, ids and hashes, so these tests read the committed files and
// call nothing.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import discarded from '../../real/vcc2020-discarded-development.json' with { type: 'json' };

const SPLITS = ['development', 'holdout'] as const;
type Split = (typeof SPLITS)[number];
const HEX_64 = /^[0-9a-f]{64}$/;

const SETS = [
  {
    name: 'harper-valley',
    recipe: 'speech-intelligibility',
    sample: 'committed',
    license: 'CC-BY-4.0',
    revision: /^0bd721e[0-9a-f]{33}$/,
    perLabel: { development: 30, holdout: 80 },
    cap: 10,
    pin: '0bd721e',
    terms: 'CC BY 4.0',
  },
  {
    name: 'icsi-mrda',
    recipe: 'turn-taking-naturalness',
    sample: 'committed',
    license: 'CC-BY-4.0',
    revision: /^icsi-release-1\.0$/,
    perLabel: { development: 20, holdout: 60 },
    cap: 15,
    pin: '1.0',
    terms: 'CC BY 4.0',
  },
  {
    name: 'vcc2020',
    recipe: 'voice-consistency',
    sample: 'manifest-only',
    license: 'CC-BY-4.0 AND ODbL-1.0 AND DbCL-1.0',
    revision: /^31f913c[0-9a-f]{33}$/,
    perLabel: { development: 40, holdout: 100 },
    cap: 10,
    pin: '31f913c',
    terms: 'CC BY 4.0, audio ODbL 1.0',
  },
  {
    name: 'vcc2020-unanimous',
    recipe: 'voice-consistency',
    sample: 'manifest-only',
    license: 'CC-BY-4.0 AND ODbL-1.0 AND DbCL-1.0',
    revision: /^31f913c[0-9a-f]{33}$/,
    perLabel: { development: 40, holdout: 40 },
    cap: 10,
    pin: '31f913c',
    terms: 'CC BY 4.0, audio ODbL 1.0',
  },
  {
    name: 'allsstar',
    recipe: 'speech-intelligibility',
    sample: 'manifest-only',
    license: 'CC-BY-4.0 AND LicenseRef-HINT-sentences',
    revision: /^allsstar-2026-11-22$/,
    perLabel: { development: 40, holdout: 100 },
    cap: 2,
    pin: 'allsstar-2026-11-22',
    terms: 'CC BY 4.0',
  },
] as const;

interface Manifest {
  name: string;
  sample: string;
  datasets: {
    revision: string;
    license: string;
    files: { path: string; sha256: string; bytes: number }[];
  }[];
  fixtures: {
    recipe: string;
    rules: {
      population?: number;
      pairsRead?: number;
      meetings?: number;
      acts?: number;
      answers?: number;
      stimuli?: number;
      talkers?: number;
      dropped: Record<string, number>;
      eligible: { pass: number; fail: number };
      perLabel: Record<Split, number>;
      cap: string;
      clips?: string;
      selectedMeetings?: Record<Split, string[]>;
      limits: Record<string, string>;
    };
    cases: {
      id: string;
      split: Split;
      group: string;
      label: boolean;
      fields: Record<string, string>;
    }[];
  }[];
}

interface Sample {
  cases: {
    evalCase: { expected?: string };
    output: { clips: Record<string, { path: string; sha256: string }> };
  }[];
}

const read = (path: string) => readFile(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

async function manifestOf(name: string) {
  const manifest = JSON.parse(await read(`../../real/manifests/${name}.json`)) as Manifest;
  const [fixture] = manifest.fixtures;
  const [dataset] = manifest.datasets;
  if (fixture === undefined || dataset === undefined) throw new Error(`${name} is empty`);
  return { manifest, fixture, dataset };
}

async function sampleOf(name: string, recipe: string) {
  return JSON.parse(await read(`../../real/samples/${name}/${recipe}.v1.json`)) as Sample;
}

const total = (counts: Record<string, number>) =>
  Object.values(counts).reduce((sum, count) => sum + count, 0);

describe('the committed manifests of the voice sets', () => {
  it.each(SETS)('$name: names its source, license and scorer', async (set) => {
    const { manifest, fixture, dataset } = await manifestOf(set.name);
    expect(manifest.name).toBe(set.name);
    expect(manifest.sample).toBe(set.sample);
    expect(fixture.recipe).toBe(set.recipe);
    expect(dataset.license).toBe(set.license);
    expect(dataset.revision).toMatch(set.revision);
    for (const file of dataset.files) expect(file.sha256).toMatch(HEX_64);
  });

  it.each(SETS)(
    '$name: has the same cases of each label in each split, and no group in both',
    async (set) => {
      const { fixture } = await manifestOf(set.name);
      expect(fixture.rules.perLabel).toEqual(set.perLabel);
      for (const split of SPLITS) {
        const labels = fixture.cases
          .filter((item) => item.split === split)
          .map((item) => item.label);
        expect(labels.filter(Boolean)).toHaveLength(set.perLabel[split]);
        expect(labels.filter((label) => !label)).toHaveLength(set.perLabel[split]);
      }
      const groupsOf = (split: Split) =>
        new Set(fixture.cases.filter((item) => item.split === split).map((item) => item.group));
      expect(
        [...groupsOf('development')].filter((group) => groupsOf('holdout').has(group)),
      ).toEqual([]);
      expect(new Set(fixture.cases.map((item) => item.id)).size).toBe(fixture.cases.length);
    },
  );

  it.each(SETS)(
    '$name: takes development from two groups at least, within its cap',
    async (set) => {
      const { fixture } = await manifestOf(set.name);
      const groups = new Set(
        fixture.cases.filter((item) => item.split === 'development').map((item) => item.group),
      );
      expect(groups.size).toBeGreaterThanOrEqual(2);
      const counts = new Map<string, number>();
      // ALLSSTAR caps per signal-to-noise block; VCC caps per language task.
      for (const { id, split, group, label } of fixture.cases) {
        const stratum = /_SNR(\w+)$/.exec(id)?.[1] ?? /_(intra|cross)-/.exec(id)?.[1] ?? '';
        const key = `${split} ${group} ${label} ${stratum}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      expect(Math.max(...counts.values())).toBeLessThanOrEqual(set.cap);
      expect(fixture.rules.cap).toContain(`at most ${set.cap} `);
    },
  );

  it.each(SETS)('$name: holds hashes and no text', async (set) => {
    const { fixture } = await manifestOf(set.name);
    for (const item of fixture.cases) {
      expect(Object.keys(item.fields).length).toBeGreaterThan(0);
      for (const value of Object.values(item.fields)) expect(value).toMatch(HEX_64);
    }
  });

  it.each([
    ['harper-valley', 'population', 1446],
    ['vcc2020', 'pairsRead', 6090],
    ['allsstar', 'stimuli', 16671],
  ] as const)('%s: the dropped and the eligible items make the %s', async (name, key, count) => {
    const { fixture } = await manifestOf(name);
    const { dropped, eligible } = fixture.rules;
    expect(fixture.rules[key]).toBe(count);
    expect(total(dropped) + eligible.pass + eligible.fail).toBe(count);
  });

  it.each(['harper-valley', 'icsi-mrda'] as const)(
    '%s: every clip of the sample is a file that the manifest hashed',
    async (name) => {
      const set = SETS.find((found) => found.name === name);
      const { dataset } = await manifestOf(name);
      const hashed = new Map(dataset.files.map(({ path, sha256 }) => [path, sha256]));
      const sample = await sampleOf(name, set?.recipe ?? '');
      expect(sample.cases.length).toBeGreaterThan(0);
      for (const item of sample.cases) {
        for (const clip of Object.values(item.output.clips)) {
          expect(hashed.get(clip.path)).toBe(clip.sha256);
        }
      }
    },
  );

  describe('icsi-mrda', () => {
    it('is indicative, and states the meetings of each split', async () => {
      const { fixture } = await manifestOf('icsi-mrda');
      const { limits, selectedMeetings, meetings, acts, dropped } = fixture.rules;
      expect(limits['status']).toMatch(/^indicative: \S/);
      expect([meetings, acts, dropped['unusableActs']]).toEqual([75, 111476, 24]);
      for (const split of SPLITS) {
        const used = fixture.cases.filter((item) => item.split === split).map((item) => item.group);
        expect(selectedMeetings?.[split]).toEqual([...new Set(used)].sort());
      }
    });

    it('names the channel files by a hexadecimal digit', async () => {
      const { fixture, dataset } = await manifestOf('icsi-mrda');
      expect(fixture.rules.clips).toContain('chan<hex digit>.sph');
      const channels = dataset.files
        .map(({ path }) => path)
        .filter((path) => path.endsWith('.sph'));
      for (const path of channels) {
        expect(path).toMatch(/^ami\/ICSIsignals\/SPH\/[A-Za-z0-9]+\/chan[0-9A-F]\.sph$/);
      }
      expect(channels.length).toBeGreaterThan(0);
    });
  });

  describe('allsstar', () => {
    it('is indicative, and counts the answers and the stimuli that it leaves out', async () => {
      const { fixture } = await manifestOf('allsstar');
      const { limits, dropped, answers, talkers } = fixture.rules;
      expect(limits['status']).toMatch(/^indicative: \S/);
      expect(answers).toBe(166710);
      expect(talkers).toBe(139);
      expect(Object.keys(dropped).sort()).toEqual(['between', 'gap']);
    });

    it('has the same number of passes and fails in each block of each split', async () => {
      const { fixture } = await manifestOf('allsstar');
      const blocks = ['0', 'n2', 'p2', 'p4'];
      for (const split of SPLITS) {
        const found = new Map<string, number>();
        for (const item of fixture.cases.filter(({ split: own }) => own === split)) {
          const key = `${/_SNR(\w+)$/.exec(item.id)?.[1]} ${item.label}`;
          found.set(key, (found.get(key) ?? 0) + 1);
        }
        expect([...found.keys()].sort()).toEqual(
          blocks.flatMap((block) => [`${block} false`, `${block} true`]).sort(),
        );
        for (const count of found.values()) {
          expect(count).toBe({ development: 10, holdout: 25 }[split]);
        }
      }
    });
  });

  describe('vcc2020-unanimous', () => {
    const cases = manifestOf('vcc2020-unanimous').then(({ fixture }) => fixture.cases);
    const clips = (rows: Awaited<typeof cases>) =>
      rows.flatMap(({ fields }) => [
        fields['output.clips.converted.sha256'],
        fields['output.clips.reference.sha256'],
      ]);
    const taskOf = (id: string) => /_(intra|cross)-/.exec(id)?.[1];
    const targetOf = (id: string) => /-(T[EFGM][FM]\d)_/.exec(id)?.[1];
    const sourceOf = (id: string) => /_(SE[FM]\d)_/.exec(id)?.[1];

    it('assigns 20 cases to each task and label in both splits', async () => {
      for (const split of SPLITS) {
        const rows = (await cases).filter((row) => row.split === split);
        for (const task of ['intra', 'cross']) {
          for (const label of [true, false]) {
            expect(
              rows.filter((row) => taskOf(row.id) === task && row.label === label),
            ).toHaveLength(20);
          }
        }
      }
    });

    it('uses different speakers and recordings in the two splits', async () => {
      const development = (await cases).filter((row) => row.split === 'development');
      const holdout = (await cases).filter((row) => row.split === 'holdout');
      for (const key of [targetOf, sourceOf]) {
        const spent = new Set(development.map(({ id }) => key(id)));
        expect(holdout.filter(({ id }) => spent.has(key(id)))).toEqual([]);
      }
      const used = new Set(clips(development));
      expect(clips(holdout).filter((hash) => used.has(hash))).toEqual([]);
    });

    it('covers both English target genders, all cross languages and both source genders in each split', async () => {
      for (const split of SPLITS) {
        const rows = (await cases).filter((row) => row.split === split);
        const targets = [...new Set(rows.map(({ id }) => targetOf(id) ?? ''))].sort();
        expect(targets.map((id) => id.slice(0, 2))).toEqual(['TE', 'TE', 'TF', 'TG', 'TM']);
        expect(targets.filter((id) => id.startsWith('TE')).map((id) => id[2])).toEqual(['F', 'M']);
        expect(new Set(targets.filter((id) => !id.startsWith('TE')).map((id) => id[2]))).toEqual(
          new Set(['F', 'M']),
        );
        const sources = [...new Set(rows.map(({ id }) => sourceOf(id) ?? ''))].sort();
        expect(sources.map((id) => id[2])).toEqual(['F', 'M']);
      }
    });

    it('shares no evaluated recording with the published original splits', async () => {
      const { fixture } = await manifestOf('vcc2020');
      const used = new Set(clips(fixture.cases));
      expect(clips(await cases).filter((hash) => used.has(hash))).toEqual([]);
    });

    it('keeps the discarded development pairs and their converted clips out of holdout', async () => {
      const holdout = (await cases).filter((row) => row.split === 'holdout');
      const spentIds = new Set(discarded.map(({ id }) => id));
      const spentClips = new Set(discarded.map(({ sha256 }) => sha256));
      expect(holdout.filter(({ id }) => spentIds.has(id))).toEqual([]);
      expect(
        holdout.filter(({ fields }) =>
          spentClips.has(fields['output.clips.converted.sha256'] ?? ''),
        ),
      ).toEqual([]);
    });
  });
});

describe('the voice sets in the spec and the README', () => {
  const spec = read('../../../../spec/calibration.md');
  const count = (value: number) => value.toLocaleString('en-US');
  const size = (bytes: number) =>
    bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;

  it.each(SETS)('$name: the spec states its split sizes and its cap', async (set) => {
    const { development, holdout } = set.perLabel;
    expect(await spec).toMatch(
      new RegExp(
        `Each split has ${development} development and ${holdout} holdout (?:calls|overlaps|pairs|stimuli) of each label, at most ${set.cap} `,
      ),
    );
  });

  it('the spec states the words of the references of the committed sample', async () => {
    const { cases } = await sampleOf('harper-valley', 'speech-intelligibility');
    const words = cases.map(
      ({ evalCase }) => (evalCase.expected ?? '').split(/\s+/).filter(Boolean).length,
    );
    expect(await spec).toContain(
      `the committed references have ${Math.min(...words)} to ${Math.max(...words)} words`,
    );
  });

  describe('the voice setup of the README', () => {
    const section = read('../../results/README.md').then(
      (text) => text.split('## Voice sets setup')[1]?.split('\n## ')[0] ?? '',
    );

    it.each(SETS)(
      '$name: states the counts, the sizes and the status of its manifest',
      async (set) => {
        const { fixture } = await manifestOf(set.name);
        const row = (await section)
          .split('\n')
          .filter((line) => line.startsWith(`| \`${set.name}\` `))
          .map((line) =>
            line
              .split('|')
              .slice(1, -1)
              .map((cell) => cell.trim()),
          )[0];
        const [, source, eligible, development, holdout, sample, status] = row ?? [];
        const { pass, fail } = fixture.rules.eligible;
        const names =
          set.name === 'icsi-mrda' ? ['backchannels', 'interruptions'] : ['pass', 'fail'];
        expect(source).toContain(set.pin);
        expect(source).toContain(set.terms);
        expect(eligible).toBe(`${count(pass)} ${names[0]}, ${count(fail)} ${names[1]}`);
        expect(development).toBe(`${set.perLabel.development} + ${set.perLabel.development}`);
        expect(holdout).toBe(`${set.perLabel.holdout} + ${set.perLabel.holdout}`);
        expect(sample).toBe(set.sample === 'committed' ? 'committed, no audio' : 'manifest-only');
        expect(status).toBe(
          set.name === 'icsi-mrda' || set.name === 'allsstar'
            ? 'indicative at most'
            : 'calibrated if the holdout supports it',
        );
      },
    );

    it('states the sizes of the downloads, the drops and the meetings that its manifests count', async () => {
      const text = await section;
      const hvb = await manifestOf('harper-valley');
      const icsi = await manifestOf('icsi-mrda');
      const vcc = await manifestOf('vcc2020');
      const bytes = (found: typeof hvb) =>
        found.dataset.files.reduce((sum, file) => sum + file.bytes, 0);
      expect(text).toContain(
        `A rebuild downloads about ${size(bytes(hvb))} for \`harper-valley\`, ${size(bytes(icsi))} for \`icsi-mrda\` and ${size(bytes(vcc))} for \`vcc2020\``,
      );
      const calls = hvb.fixture.rules;
      expect(text).toContain(`${count(calls.population ?? 0)} calls of`);
      expect(text).toContain(`The rating 4 is left out (${calls.dropped['rating']} calls)`);
      expect(text).toContain(`on the other channel (${calls.dropped['channel']})`);
      expect(text).toContain(`an unknown word (${calls.dropped['unknown']})`);
      const { meetings, acts, dropped, selectedMeetings } = icsi.fixture.rules;
      expect(text).toContain(
        `${meetings} meetings and ${count(acts ?? 0)} dialogue acts, of which ${dropped['unusableActs']} have no usable tag or channel`,
      );
      const [development, holdout] = [
        selectedMeetings?.development.length ?? 0,
        selectedMeetings?.holdout.length ?? 0,
      ];
      const channels = icsi.dataset.files.filter(({ path }) => path.endsWith('.sph')).length;
      expect(text).toContain(
        `The seed picks ${development + holdout} meetings (${development} for development, ${holdout} for holdout) and ${channels} channel files`,
      );
      const pairs = vcc.fixture.rules;
      expect(text).toContain(
        `${count(pairs.pairsRead ?? 0)} pairs of a converted utterance and a natural recording; ${pairs.dropped['natural']} controls and ${pairs.dropped['ties']} ties are left out`,
      );
      const left = await manifestOf('allsstar');
      const { stimuli = 0, answers = 0, talkers = 0, dropped: skipped } = left.fixture.rules;
      const [speechbox, archive] = left.manifest.datasets;
      const speechboxBytes = (speechbox?.files ?? []).reduce((sum, file) => sum + file.bytes, 0);
      expect(text).toContain(
        `${talkers} talkers read two lists of 60 sentences. The response files hold ${count(stimuli)} stimuli (${talkers * 120 - stimuli} fewer than ${talkers} × 120, because some talkers have 118 or 119 sentences) and ${count(answers)} answers of ten listeners. ${count(skipped['between'] ?? 0)} stimuli between 50% and 90% are left out, and ${skipped['gap']} stimuli of two talkers whose list the archive holds in part`,
      );
      expect(text).toContain(
        `the noise (${size(speechboxBytes)}) and reads the end and ${left.fixture.cases.length} members of a ${size(archive?.files[0]?.bytes ?? 0)} archive by HTTP range`,
      );
    });
  });
});
