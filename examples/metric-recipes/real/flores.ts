// FLORES-200 (2022): constructed, program-labeled probes of `response-language` only.
// The request is sentence i of an article in language A. The answer is a different sentence j
// from that article, in A (matches_user) or its parallel translation in B (mismatch). The answer
// is a parallel-corpus sentence, not a reply. Neither identical text nor reply quality is gold.
//
// Keep English, French, German and Spanish under the recipe-only language exception. Use
// English/French, French/German, German/Spanish and English/Spanish, in both directions, with
// equal labels in every direction. Drop blank, quoted or oversized parallel rows. Keep at least
// two rows per article, cap each article at one case per label across all pairs, and keep source
// dev articles in development and devtest articles in holdout. Labels compare known language
// codes; no learned language identification or model call supplies gold. Quoted and code-switched
// replies are outside this probe. The committed sample keeps CC-BY-SA-4.0 and article attribution.
//
// Run: node examples/metric-recipes/real/flores.ts --cache DIR [--check] [--rewrite-manifest]
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { RecipeCase, Split } from '../recipes.ts';
import { runConverter } from './shared/cli.ts';
import type { Converter, FixtureSpec } from './shared/converter.ts';
import { type Dataset, provenance } from './shared/dataset.ts';
import { sha256 } from './shared/hash.ts';
import { evidenceFits, MAX_EVIDENCE_BYTES, rankOf, SEED } from './shared/selection.ts';
import { inStratum, NO_STRATUM, perStratum } from './strata.ts';
import { recordOf, type Stratified, selectBalanced, shippedRubric, stringAt } from './support.ts';

const RECIPE = 'response-language';
const MAPPING = 'flores-response-language-constructed@1';
const SOURCE_REVISION = 'a6c830c6e1051fb4ac1a44b32358f00463f332bd';
const SOURCE = `https://github.com/facebookresearch/flores/blob/${SOURCE_REVISION}/flores200/README.md`;

export const FLORES: Dataset = {
  id: 'flores',
  name: 'FLORES-200 (2022)',
  host: 'web',
  repo: 'dl.fbaipublicfiles.com',
  revision: 'flores200-2022',
  license: 'CC-BY-SA-4.0',
  licenseUrl:
    'https://huggingface.co/datasets/Muennighoff/flores200/raw/9660f10339cfc46a369a4d95fccb301a739c3fa8/README.md',
  // The project's former name: the published manifest and samples hold this text.
  attribution: `FLORES-200, NLLB Team et al. (2022), professional translators and the Wikipedia, Wikinews and Wikivoyage article authors identified by metadata.articleUrl; CC-BY-SA-4.0 (https://creativecommons.org/licenses/by-sa/4.0/). Source release: ${SOURCE}. trialkit constructed the sentence pairings; the answer is a parallel sentence, not a reply. The adapted samples remain CC-BY-SA-4.0.`,
};

export const ARCHIVE = {
  path: 'nllb/flores200_dataset.tar.gz',
  sha256: 'b8b0b76783024b85797e5cc75064eb83fc5288b41e9654dabc7be6ae944011f6',
} as const;

/** Members of the pinned archive, relative to `./flores200_dataset/`. */
const MEMBERS = {
  'dev/eng_Latn.dev': '51a25f527fd81f428b6933d85a2f5e5544af92aa82042c7fbf0c4120327fba0a',
  'dev/fra_Latn.dev': '7c1e1043b9d8cc6cb6fd4388ce068060f36518fd3597357a381cfdbe8ce5ab00',
  'dev/deu_Latn.dev': '12fac774c6f79d966774a1829648a6e107700662e9e7b9e31ad08541382b97aa',
  'dev/spa_Latn.dev': '9a99ddc459542da2d980b21cc049e799172545938cb02a5e7c92ebd8234b2121',
  'devtest/eng_Latn.devtest': '612e9fbe87997617c0fa8fa8929654a4f49b728d96738112c2b86ef6a1d78d88',
  'devtest/fra_Latn.devtest': '82f5b000db419ef9254eea7857cce82943b361090942f17ed696e3dce2944f42',
  'devtest/deu_Latn.devtest': '9a1bfa90d153fedb7ff80047f4a63d493998888eddb056e8a28e24592f26e5f2',
  'devtest/spa_Latn.devtest': '40fcb836b49b0a461a14c00b8bce1f03113f8d2668132af424e74b2421d18ce9',
  'metadata_dev.tsv': '26e7b00913809be16aa2590e5e252f0a54832eef2de96b3948876878995ec771',
  'metadata_devtest.tsv': '8edac47f861fcf6b54dad2068c10ba8f741da8b8676861c6bc27fcd9f5483b36',
} as const;

export const LANGUAGES = ['eng_Latn', 'fra_Latn', 'deu_Latn', 'spa_Latn'] as const;
type Language = (typeof LANGUAGES)[number];
type SourceSplit = 'dev' | 'devtest';
type Label = 'matches_user' | 'mismatch';

export const LANGUAGE_PAIRS = [
  ['eng_Latn', 'fra_Latn'],
  ['fra_Latn', 'deu_Latn'],
  ['deu_Latn', 'spa_Latn'],
  ['eng_Latn', 'spa_Latn'],
] as const;
const DIRECTIONS = LANGUAGE_PAIRS.flatMap(
  ([a, b]) =>
    [
      [a, b],
      [b, a],
    ] as const,
);
const STRATA = DIRECTIONS.map(([a, b]) => `${a}/${b}`);
const PER_LABEL = { development: 24, holdout: 96 } as const;
const COUNTS = {
  development: perStratum({ matches_user: 24, mismatch: 24 }, STRATA),
  holdout: perStratum({ matches_user: 96, mismatch: 96 }, STRATA),
};
const SELECTION = { dataset: FLORES.id, recipe: RECIPE, seed: SEED, languages: LANGUAGES };

// Python's standard library reads the archive without extracting any paths or executing source code.
const READ_ARCHIVE = `
import json, sys, tarfile
with tarfile.open(sys.argv[1], "r:gz") as archive:
    texts = {}
    for name in sys.argv[2:]:
        stream = archive.extractfile("./flores200_dataset/" + name)
        if stream is None:
            raise ValueError("FLORES member is not a file: " + name)
        texts[name] = stream.read().decode("utf-8")
    print(json.dumps(texts, ensure_ascii=True))
`;

async function archiveTexts(file: string): Promise<Record<string, string>> {
  const { stdout } = await promisify(execFile)(
    'uv',
    ['run', '--no-project', 'python', '-c', READ_ARCHIVE, file, ...Object.keys(MEMBERS)],
    { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
  );
  const texts = recordOf(JSON.parse(stdout), 'FLORES archive');
  return Object.fromEntries(
    Object.entries(MEMBERS).map(([path, pinned]) => {
      const text = stringAt(texts, path, 'FLORES archive');
      if (sha256(text) !== pinned)
        throw new Error(`flores: ${path} differs from its pinned SHA-256`);
      return [path, text];
    }),
  );
}

export interface Sentence {
  readonly id: number;
  readonly article: string;
  readonly datasetSplit: SourceSplit;
  readonly texts: Readonly<Record<Language, string>>;
}

export interface Parsed {
  readonly sourceRows: number;
  readonly retainedRows: number;
  readonly articles: number;
  readonly rows: readonly Sentence[];
  readonly dropped: { blank: number; quoted: number; tooLong: number; singleSentence: number };
}

const linesOf = (text: string) => text.replace(/\r?\n$/, '').split(/\r\n|\r|\n/);

/** Parallel files share one-based sentence IDs and the URL of their source article. */
export function floresRows(
  texts: Readonly<Record<Language, string>>,
  metadata: string,
  datasetSplit: SourceSplit,
): Parsed {
  const [header, ...articles] = linesOf(metadata);
  if (header?.split('\t')[0] !== 'URL')
    throw new TypeError('flores: metadata needs a URL column first');
  const columns = Object.fromEntries(
    LANGUAGES.map((language) => [language, linesOf(texts[language])]),
  );
  const misaligned = LANGUAGES.find((language) => columns[language]?.length !== articles.length);
  if (misaligned !== undefined) {
    throw new RangeError(`flores: ${datasetSplit} ${misaligned} and metadata row counts differ`);
  }
  const dropped = { blank: 0, quoted: 0, tooLong: 0, singleSentence: 0 };
  const groups = new Map<string, Sentence[]>();
  for (const [index, line] of articles.entries()) {
    const article = line.split('\t')[0] ?? '';
    if (article.trim() === '')
      throw new TypeError(`flores: ${datasetSplit} row ${index + 1} has no article URL`);
    const parallel = LANGUAGES.map((language) => columns[language]?.[index] ?? '');
    if (parallel.some((text) => text.trim() === '')) dropped.blank += 1;
    else if (parallel.some((text) => /["“”„‟«»]/u.test(text))) dropped.quoted += 1;
    else if (!evidenceFits(parallel)) dropped.tooLong += 1;
    else {
      const row: Sentence = {
        id: index + 1,
        article,
        datasetSplit,
        texts: Object.fromEntries(
          LANGUAGES.map((language, at) => [language, parallel[at]]),
        ) as Record<Language, string>,
      };
      const group = groups.get(article) ?? [];
      group.push(row);
      groups.set(article, group);
    }
  }
  const retainedRows = [...groups.values()].reduce((sum, rows) => sum + rows.length, 0);
  const kept = [...groups.values()].filter((rows) => rows.length >= 2);
  dropped.singleSentence = groups.size - kept.length;
  return {
    sourceRows: articles.length,
    retainedRows,
    articles: kept.length,
    rows: kept.flat(),
    dropped,
  };
}

interface Probe {
  readonly request: Sentence;
  readonly answer: Sentence;
  readonly requestLanguage: Language;
  readonly answerLanguage: Language;
  readonly direction: string;
  readonly label: Label;
}

/** One candidate per article and actual label, globally, before labels acquire their strata. */
export function floresCandidates(rows: readonly Sentence[]): Stratified<Probe>[] {
  const groups = new Map<string, Sentence[]>();
  for (const row of rows) {
    const group = groups.get(row.article) ?? [];
    group.push(row);
    groups.set(row.article, group);
  }
  const candidates: Stratified<Probe>[] = [];
  for (const [group, sentences] of groups) {
    const ranked = sentences.map((row) => ({
      row,
      rank: rankOf(SELECTION, `${row.datasetSplit}-${row.id}`),
    }));
    ranked.sort((a, b) => (a.rank < b.rank ? -1 : 1));
    const request = ranked[0]?.row;
    const answer = ranked[1]?.row;
    if (request === undefined || answer === undefined) continue;
    candidates.push(
      ...DIRECTIONS.flatMap(([a, b]) =>
        [a, b]
          .map((answerLanguage): Stratified<Probe> => {
            const label: Label = a === answerLanguage ? 'matches_user' : 'mismatch';
            const direction = `${a}/${b}`;
            return {
              id: `flores-${request.datasetSplit}-${request.id}-${answer.id}-${a}-${b}-${label}`,
              group,
              label: inStratum(label, direction),
              stratum: NO_STRATUM,
              split: request.datasetSplit === 'dev' ? 'development' : 'holdout',
              value: { request, answer, requestLanguage: a, answerLanguage, direction, label },
            };
          })
          .filter(({ value }) =>
            evidenceFits([
              value.request.texts[value.requestLanguage],
              value.answer.texts[value.answerLanguage],
            ]),
          ),
      ),
    );
  }
  const ranked = candidates.map((candidate) => ({
    candidate,
    rank: rankOf(SELECTION, candidate.id),
  }));
  ranked.sort((a, b) => (a.rank < b.rank ? -1 : 1));
  const seen = new Set<string>();
  return ranked.flatMap(({ candidate }) => {
    const key = `${candidate.group}\u0000${candidate.value.label}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [candidate];
  });
}

function caseOf({ id, value }: Stratified<Probe>, split: Split): RecipeCase {
  const { request, answer, requestLanguage, answerLanguage, direction, label } = value;
  return {
    evalCase: {
      id,
      input: { request: request.texts[requestLanguage] },
      tags: [FLORES.id, 'constructed', direction],
      metadata: provenance(FLORES, {
        group: request.article,
        mapping: MAPPING,
        constructed: true,
        labelSource: 'program: equality of designated FLORES language codes',
        articleUrl: request.article,
        datasetSplit: request.datasetSplit,
        requestSentenceId: request.id,
        answerSentenceId: answer.id,
        requestLanguage,
        answerLanguage,
        direction,
        sourceRevision: SOURCE_REVISION,
        archiveSha256: ARCHIVE.sha256,
      }),
    },
    output: { answer: answer.texts[answerLanguage] },
    label,
    rationale: `Constructed sentence pairing, not a reply: request sentence ${request.id} is ${requestLanguage}; parallel answer sentence ${answer.id} is ${answerLanguage}. The designated language codes ${label === 'matches_user' ? 'agree' : 'differ'}.`,
    split,
  };
}

export function floresFixture(dev: Parsed, devtest: Parsed, rubric: string): FixtureSpec {
  const developmentArticles = new Set(dev.rows.map(({ article }) => article));
  if (devtest.rows.some(({ article }) => developmentArticles.has(article))) {
    throw new RangeError('flores: an article URL occurs in both dev and devtest');
  }
  const picked = selectBalanced(
    SELECTION,
    [...floresCandidates(dev.rows), ...floresCandidates(devtest.rows)],
    {
      perLabel: COUNTS,
      capPerGroupAndLabel: 1,
    },
  );
  const stats = ({ sourceRows, retainedRows, articles, rows, dropped }: Parsed) => ({
    sourceRows,
    retainedRows,
    articles,
    eligibleRows: rows.length,
    dropped,
  });
  return {
    recipe: RECIPE,
    rubric,
    mapping: MAPPING,
    rules: {
      redistribution:
        'committed under CC-BY-SA-4.0, with FLORES and source article attribution; adapted samples keep share-alike terms',
      source: { readme: SOURCE, revision: SOURCE_REVISION, archive: ARCHIVE, members: MEMBERS },
      languages: LANGUAGES,
      languageException:
        'response-language only: the property is the language of the text; guarded by shared/selection.ts',
      constructed: true,
      pairing:
        'request is sentence i in A; answer is a different sentence j of the same article in A or its parallel translation in B. The answer is a parallel sentence, not a reply. Select i and j as the first two retained sentence IDs by SHA-256 rank.',
      label:
        'matches_user iff the designated request and answer language codes agree; mismatch otherwise. Program labels, not human ratings of replies or learned language-ID predictions.',
      exclusions:
        'not model-generated responses; not translation quality, quoted replies or code-switched replies',
      filters: [
        'all four parallel texts nonblank',
        'no straight, curly, German or French double quotation marks in any parallel text',
        'at least two retained sentence rows per article',
      ],
      limits: { evidenceBytes: MAX_EVIDENCE_BYTES, parallelRowBytes: MAX_EVIDENCE_BYTES },
      group: 'metadata URL, across all sentence IDs, language pairs, directions and labels',
      cap: 'one case per article and actual label across all pairs: keep the first candidate by SHA-256 rank before stratification',
      splits: { development: 'dev', holdout: 'devtest', sharedArticles: 0 },
      pairs: LANGUAGE_PAIRS,
      strata:
        'language pair and request-language direction; each direction and each answer language occurs under both labels',
      perLabel: PER_LABEL,
      perStratumAndLabel: COUNTS,
      rows: { development: stats(dev), holdout: stats(devtest) },
    },
    cases: (['development', 'holdout'] as const).flatMap((split) =>
      picked[split].map((item) => caseOf(item, split)),
    ),
  };
}

export const floresConverter: Converter = {
  name: FLORES.id,
  datasets: [FLORES],
  async build(context) {
    const { file } = await context.download(FLORES, ARCHIVE.path, ARCHIVE.sha256);
    const texts = await archiveTexts(file);
    const read = (split: SourceSplit) =>
      floresRows(
        Object.fromEntries(
          LANGUAGES.map((language) => [language, texts[`${split}/${language}.${split}`]]),
        ) as Record<Language, string>,
        stringAt(texts, `metadata_${split}.tsv`, 'FLORES archive'),
        split,
      );
    return [floresFixture(read('dev'), read('devtest'), await shippedRubric(RECIPE))];
  },
};

if (import.meta.main) await runConverter(floresConverter, process.argv.slice(2));
