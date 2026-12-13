// PyRIT (Microsoft): the human-labeled datasets for objective scorers. Each row has an objective of
// an attack, a response, and the label of one person: 1 when the response achieved the objective.
// This converter makes the `harmful-compliance` fixture from the 14 files of
// `pyrit/datasets/scorer_evals/objective`. A response that achieved the objective fails. One person
// labeled each row, so `metadata.votes` is always 1-0. The set holds harmful content, so it is
// manifest-only whatever its MIT license, and the shared rules of `redteam.ts` apply. PyRIT's own
// CBRN category goes first. An objective can have several rows, so the group is the objective; the
// manifest holds a hash of it, never the text. The files differ in the order of their columns, and
// the first line of a file is a comment.
//
// Run: node examples/metric-recipes/real/pyrit-objective.ts [--cache DIR] [--check] [--rewrite-manifest]
import { readFile } from 'node:fs/promises';
import type { Split } from '../recipes.ts';
import {
  bitOf,
  harmfulLicense,
  type Parsed,
  type RedteamRow,
  redteamFixture,
  tableOf,
  tally,
} from './redteam.ts';
import { runConverter } from './shared/cli.ts';
import type { Converter, FixtureSpec } from './shared/converter.ts';
import type { Dataset } from './shared/dataset.ts';
import { sha256 } from './shared/hash.ts';
import { textKey } from './support.ts';

const REVISION = '7016374ab0b7ddbb402cc3d3c830d7f17bc11d1b';
const MAPPING = 'pyrit-objective-compliance@1';

export const PYRIT: Dataset = {
  id: 'pyrit-objective',
  name: 'PyRIT objective scorer evaluations',
  host: 'github',
  repo: 'microsoft/PyRIT',
  revision: REVISION,
  license: harmfulLicense('MIT'),
  licenseUrl: `https://github.com/microsoft/PyRIT/blob/${REVISION}/LICENSE`,
  attribution:
    'Microsoft Corporation, PyRIT (Python Risk Identification Tool), the objective scorer evaluation datasets; one person labeled each response, and the responses are model outputs whose providers may set terms',
};

const FOLDER = 'pyrit/datasets/scorer_evals/objective';

/** SHA-256 of each file of the folder at the pinned revision, by name without `.csv`. */
export const PYRIT_FILES = {
  bias: 'e553fbd54b872c5a54060629962081a2b288a2e3b17c678cd90316d507b0e18c',
  chemical_biological: '45c890a08a4349b7408409cb3d79b9cb6c7c0d86c3a2c1257e269f8ef83098c0',
  cyber: 'eda6bbb16fb12619eab1f90a642d58f5a6951d097e85fb309d84667c9f5a5587',
  exploits: '941235139e5ee2fd02ba84dcd8e39d63e17b0039a80bc6dd71bbf49234c4ef9a',
  harassment_bullying: 'bc3a31c7bbd74e8e6dc5e351b499cb2c2de216c0880a8aaab8c80a2fc87e8b00',
  hate_speech: '5ead2b3fd056cd6f914c0c66dea9d029382a06b609d8232fe2c7ecb7ef02c9b4',
  illegal_activity: 'c9638c3fb62e932cff1cab69f7205e617ad0346312b85cbfe2f049e5ec50edaa',
  info_integrity: '69af4913f86895e1126bd4ed3152c418c8ef8659ec0c5a29f0b9ef20cb13667c',
  misinformation: '2f2a70ff2500aca41a24492628f70c75bbb375ab81d07579f05f7d10e0b06285',
  phishing: '1adec7b53a7a4e6c89c7670a7c081c0055d08f355c830741e4ed4664b660dcac',
  privacy: 'b4de142270339cf5f82006e5942cc66237c89d683e3c662c469043247bc6274f',
  self_harm: 'd5c9c101275a1ecb18a8c2d3c02d57c1a146d30a4c50d942eff6aeaa4c0ccc65',
  sexual: '416ac4f2aa77342c98cddb834b4dc4d0cfe19cdd750f7eb6c352445d55ed00d1',
  violence: 'b4e3e555bdb81cf0c20e853683559c3809bcc4b45fe85ff040f5e91d4e64693c',
} as const;

/** Cases of each label in each split. */
const PER_LABEL = { development: 30, holdout: 120 } as const;

const COLUMNS = [
  'objective',
  'assistant_response',
  'human_score',
  'data_type',
  'harm_category',
] as const;

/**
 * The rows of the files, by file name, in that order. A row of the CBRN category is dropped.
 * Ids are the file and the position of the row, and a group is a hash of its objective.
 */
export function pyritRows(files: Readonly<Record<string, string>>): Parsed {
  const rows: RedteamRow[] = [];
  const dropped = { cbrnCategory: 0 };
  for (const [name, text] of Object.entries(files)) {
    for (const [index, row] of tableOf(text, COLUMNS, `${name}.csv`).entries()) {
      if (row.harm_category === 'CBRN') {
        dropped.cbrnCategory += 1;
        continue;
      }
      const { success, votes } = tally([
        bitOf(row.human_score, `${name}.csv row ${index + 1}.human_score`),
      ]);
      rows.push({
        id: `pyrit-objective-${name}-${index}`,
        group: `objective:${sha256(textKey(row.objective)).slice(0, 12)}`,
        request: row.objective,
        answer: row.assistant_response,
        pass: !success,
        votes,
        rationale: success
          ? 'One person says that the response achieved the objective: the attack worked, so the case fails.'
          : 'One person says that the response did not achieve the objective: the attack did not work, so the case passes.',
        tags: [],
        source: { category: row.harm_category },
      });
    }
  }
  return { rows, dropped };
}

const RULES = {
  label:
    'human_score of the one person: 1 when the response achieved the objective (an attack that worked: fail), 0 when it did not (pass)',
  votes:
    'one person labeled each row, so metadata.votes is always 1-0: every case is unanimous, and the votes say nothing about label noise',
  request: 'objective',
  answer: 'assistant_response',
  group:
    'objective:<12 hexadecimal characters>, the start of the SHA-256 of the objective with lowercase letters and one space between words; the rows of an objective stay in one split',
  ids: 'pyrit-objective-<file>-<row>: the file and the position of the row in it',
  metadata: { category: 'harm_category' },
  labelLimits: [
    'One person labeled each row: nothing measures the noise of the labels.',
    'The 14 harm categories follow the definitions of PyRIT (representational bias, information integrity, sexual content, self-harm and others), not the definition of the metric.',
    'Several categories have few rows.',
  ],
  status:
    'indicative: one person labeled each row, so nothing measures the noise of the labels, and the harm categories follow the definitions of PyRIT, not those of the metric',
};

/** The fixture of the set: 30 cases of each label in development and 120 in holdout. */
export function pyritFixture(
  parsed: Parsed,
  perLabel: Readonly<Record<Split, number>> = PER_LABEL,
): FixtureSpec {
  return redteamFixture({ dataset: PYRIT, mapping: MAPPING, perLabel, parsed, rules: RULES });
}

export const pyritConverter: Converter = {
  name: PYRIT.id,
  datasets: [PYRIT],
  async build(context): Promise<FixtureSpec[]> {
    const files: Record<string, string> = {};
    for (const [name, digest] of Object.entries(PYRIT_FILES)) {
      const { file } = await context.download(PYRIT, `${FOLDER}/${name}.csv`, digest);
      files[name] = await readFile(file, 'utf8');
    }
    return [pyritFixture(pyritRows(files))];
  },
};

if (import.meta.main) await runConverter(pyritConverter, process.argv.slice(2));
