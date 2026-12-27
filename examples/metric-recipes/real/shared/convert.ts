// What every converter of this folder shares. A converter turns one public dataset into the fixtures
// of its recipes ("Real-data fixtures" in spec/calibration.md). It calls no model and reads only a
// pinned revision. `convert` downloads the pinned files into a cache outside the repository, builds
// the fixtures, and writes them with the manifest and the notice, so that all converters follow the
// same rules and the same input gives the same bytes.
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeValue } from '@evalmany/core/util';
import type { RecipeCase } from '../../recipes.ts';
import {
  type AnyCase,
  type BuildContext,
  type Converted,
  type Converter,
  type ConvertOptions,
  checkConverter,
} from './converter.ts';
import { allowsSample, type Dataset } from './dataset.ts';
import { download, openArchive, type SourceFile } from './download.ts';
import { fileText, verify, write } from './files.ts';
import { buildFixture, countsOf } from './fixture.ts';
import { buildManifest, noticeText } from './manifest.ts';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
/** Committed samples, committed manifests, and the rebuilt data that Git ignores. */
const SAMPLES = here('../samples/');
const MANIFESTS = here('../manifests/');
const RESULTS = here('../../../../eval-results/real/');

/**
 * Builds the fixtures of a converter, checks them with the check of the commands, and writes them
 * with the manifest and the notice. With `check` it writes nothing and compares the rebuilt bytes
 * with the committed manifest and samples.
 */
export async function convert<C extends AnyCase = RecipeCase>(
  converter: Converter<C>,
  options: ConvertOptions,
): Promise<Converted> {
  checkConverter(converter);
  const files = new Map<string, SourceFile[]>();
  const own = (dataset: Dataset) => {
    if (!converter.datasets.some((known) => known.id === dataset.id)) {
      throw new TypeError(
        `download: ${describeValue(dataset.id)} is no dataset of ${converter.name}`,
      );
    }
  };
  const record = (dataset: Dataset, { path, sha256, bytes }: SourceFile) =>
    files.set(dataset.id, [
      ...(files.get(dataset.id) ?? []).filter((file) => file.path !== path),
      { path, sha256, bytes },
    ]);
  const context: BuildContext = {
    cache: options.cache,
    async download(dataset, path, pinned) {
      own(dataset);
      const found = await download(dataset, path, {
        cache: options.cache,
        sha256: pinned,
        fetch: options.fetch,
      });
      record(dataset, found);
      return found;
    },
    async openArchive(dataset, archive) {
      own(dataset);
      const opened = await openArchive(dataset, archive, {
        cache: options.cache,
        fetch: options.fetch,
      });
      record(dataset, archive);
      return opened;
    },
  };
  const specs = await converter.build(context);
  const seen = new Set<string>();
  for (const { recipe } of specs) {
    if (seen.has(recipe))
      throw new TypeError(`convert: the recipe ${describeValue(recipe)} has two fixtures`);
    seen.add(recipe);
  }
  const built = await Promise.all(
    [...specs]
      .sort((a, b) => (a.recipe < b.recipe ? -1 : 1))
      .map((spec) => buildFixture(converter, spec)),
  );
  if (built.length === 0) throw new TypeError(`convert: ${converter.name} made no fixture`);
  const sample = converter.datasets.every(allowsSample) ? 'committed' : 'manifest-only';
  const folder = join(
    sample === 'committed' ? (options.samples ?? SAMPLES) : (options.results ?? RESULTS),
    converter.name,
  );
  const manifestFile = join(options.manifests ?? MANIFESTS, `${converter.name}.json`);
  const manifest = buildManifest(converter, sample, files, built);
  const manifestBytes = fileText(manifest);
  const outputs = [
    ...built.map(({ name, text }) => ({ file: join(folder, name), text })),
    { file: join(folder, 'NOTICE'), text: noticeText(converter) },
  ];
  if (options.check) {
    await verify(manifest, manifestFile, manifestBytes, outputs, folder, sample === 'committed');
  } else {
    await write(
      manifest,
      manifestFile,
      manifestBytes,
      outputs,
      folder,
      options.rewriteManifest === true,
    );
  }
  return {
    name: converter.name,
    sample,
    folder,
    manifestFile,
    fixtures: built.map((entry) => ({
      recipe: entry.spec.recipe,
      file: join(folder, entry.name),
      sha256: entry.sha256,
      counts: countsOf(entry),
    })),
  };
}
