// The manifest and the notice of a conversion: which sources it read and what it made of them.
import type { AnyCase, Converted, ConverterIdentity } from './converter.ts';
import type { SourceFile } from './download.ts';
import { type BuiltFixture, textFields } from './fixture.ts';
import { sha256 } from './hash.ts';
import { SEED } from './selection.ts';

export function buildManifest<C extends AnyCase>(
  converter: ConverterIdentity,
  sample: Converted['sample'],
  files: ReadonlyMap<string, readonly SourceFile[]>,
  built: readonly BuiltFixture<C>[],
): unknown {
  return {
    name: converter.name,
    seed: SEED,
    sample,
    datasets: converter.datasets.map((dataset) => ({
      id: dataset.id,
      name: dataset.name,
      host: dataset.host,
      repo: dataset.repo,
      revision: dataset.revision,
      license: dataset.license,
      licenseUrl: dataset.licenseUrl,
      attribution: dataset.attribution,
      files: [...(files.get(dataset.id) ?? [])]
        .sort((a, b) => (a.path < b.path ? -1 : 1))
        .map(({ path, sha256: digest, bytes }) => ({ path, sha256: digest, bytes })),
    })),
    fixtures: built.map((entry) => ({
      recipe: entry.spec.recipe,
      version: entry.version,
      mapping: entry.spec.mapping,
      rubricSha256: sha256(entry.spec.rubric),
      fixtureSha256: entry.sha256,
      rules: entry.spec.rules,
      cases: entry.fixture.cases.map((item) => ({
        id: item.evalCase.id,
        split: item.split,
        group: item.evalCase.metadata?.['group'] ?? '',
        label: item.label,
        fields: textFields(item),
      })),
    })),
  };
}

/** The notice of a folder of fixtures: who made the texts, and under which license. */
export function noticeText(converter: ConverterIdentity): string {
  const lines = [
    'NOTICE',
    '',
    // The project's former name: `--check` compares this text with the published samples.
    'These fixtures were converted from public datasets for the metric recipe calibration of trialkit',
    '(examples/metric-recipes). The texts belong to their authors and keep the licenses below.',
  ];
  for (const dataset of converter.datasets) {
    const { host, repo, revision } = dataset;
    const pages = {
      huggingface: `https://huggingface.co/datasets/${repo}/tree/${revision}`,
      github: `https://github.com/${repo}/tree/${revision}`,
      web: `https://${repo}/`,
    };
    lines.push(
      '',
      `${dataset.name} (${dataset.id})`,
      `  Source: ${pages[host]}`,
      `  Revision: ${revision}`,
      `  License: ${dataset.license} (${dataset.licenseUrl})`,
      `  Credit: ${dataset.attribution}`,
    );
  }
  return `${lines.join('\n')}\n`;
}
