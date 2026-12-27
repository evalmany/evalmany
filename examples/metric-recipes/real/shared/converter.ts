// What a converter is, what it hands `convert`, and what `convert` returns.
import { describeValue } from '@evalmany/core/util';
import type { RecipeCase, Split } from '../../recipes.ts';
import type { AudioCase } from './audio.ts';
import { checkDataset, type Dataset, NAME } from './dataset.ts';
import type { Archive, Downloaded, OpenedArchive } from './download.ts';

/** The cases of a converter: those of a recipe of the text commands, or of an audio recipe. */
export type AnyCase = RecipeCase | AudioCase;

/** The fixture of one recipe that a converter makes. */
export interface FixtureSpec<C extends AnyCase = RecipeCase> {
  /**
   * The id of the recipe, or of the audio recipe of a voice scorer. The file is
   * `<recipe>.v<version>.json`, with the version of its template or of the audio fixture format.
   */
  readonly recipe: string;
  readonly rubric: string;
  /** `<name>@<version>` of the conversion rule, as in `metadata.mapping` of each case. */
  readonly mapping: string;
  /** The filters, caps and counts of the selection, for the manifest. Any JSON value. */
  readonly rules: unknown;
  readonly cases: readonly C[];
}

/** What a converter hands `convert`. */
export interface Converter<C extends AnyCase = RecipeCase> {
  /** The folder, the manifest and the notice: the id of its dataset, for a converter of one. */
  readonly name: string;
  readonly datasets: readonly Dataset[];
  build(context: BuildContext): Promise<FixtureSpec<C>[]>;
}

export interface BuildContext {
  /** The folder of the cache, outside the repository: where a converter finds files that it made. */
  readonly cache: string;
  /**
   * Downloads a file of the dataset into the cache, and checks the SHA-256 that the converter pins.
   * Omit the pin only for a recording that the seed selects ("Audio sets" in spec/calibration.md):
   * the manifest records its SHA-256, and a rebuild with other bytes fails `--check`.
   */
  download(dataset: Dataset, path: string, sha256?: string): Promise<Downloaded>;
  /**
   * Opens a ZIP archive of the dataset that is too big to download, and reads its members by HTTP
   * range into the cache. The archive is pinned by its size, and the manifest records its path,
   * SHA-256 and size: a member has no pin, and the manifest records its SHA-256 in the case that
   * names it.
   */
  openArchive(dataset: Dataset, archive: Archive): Promise<OpenedArchive>;
}

export interface ConvertOptions {
  /** The folder of the cache, outside the repository. */
  cache: string;
  /** Rebuild and compare with the committed manifest and samples, and write nothing. */
  check?: boolean | undefined;
  /** Replace a committed manifest that differs. */
  rewriteManifest?: boolean | undefined;
  /** Replace the folder of committed samples, the manifests and the rebuilt data, for tests. */
  samples?: string | undefined;
  manifests?: string | undefined;
  results?: string | undefined;
  fetch?: typeof fetch | undefined;
}

export interface Converted {
  readonly name: string;
  readonly sample: 'committed' | 'manifest-only';
  /** The folder of the fixtures and the notice. */
  readonly folder: string;
  readonly manifestFile: string;
  readonly fixtures: readonly {
    readonly recipe: string;
    readonly file: string;
    readonly sha256: string;
    readonly counts: Record<Split, Record<string, number>>;
  }[];
}

/** The name and the datasets of a converter: all that the checks of its identity and its notice read. */
export type ConverterIdentity = Pick<Converter<AnyCase>, 'name' | 'datasets'>;

export function checkConverter(converter: ConverterIdentity): void {
  if (!NAME.test(converter.name)) {
    throw new TypeError(
      `converter.name must be lowercase words joined by "-", got ${describeValue(converter.name)}`,
    );
  }
  if (converter.datasets.length === 0) throw new TypeError('converter.datasets must not be empty');
  const ids = new Set<string>();
  for (const dataset of converter.datasets) {
    checkDataset(dataset);
    if (ids.has(dataset.id))
      throw new TypeError(`converter.datasets has the id ${describeValue(dataset.id)} twice`);
    ids.add(dataset.id);
  }
}
