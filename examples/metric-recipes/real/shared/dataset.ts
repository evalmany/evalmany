// A dataset at a pinned revision, and what a converter says about it in every case it makes.
import type { Metadata } from '@evalmany/core';
import { describeValue } from '@evalmany/core/util';

/** Lowercase words joined by `-`: the form of a dataset id, a converter name and a recipe id. */
export const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HEX_40 = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;
const HOSTNAME = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
const RELEASE = /^[\w.-]+$/;
/** The licenses that allow a committed sample: permissive and covering the text. */
const REDISTRIBUTABLE = /^(?:MIT|Apache-2\.0|CC0-1\.0|CC-BY-[1-4]\.0|CC-BY-SA-[1-4]\.0)$/;

/** A dataset at a pinned revision: where to read it, and under which license. */
export interface Dataset {
  /** Lowercase letters, digits and `-`: the folder, the manifest and `metadata.dataset`. */
  readonly id: string;
  /** The name that people use, for the notice. */
  readonly name: string;
  /** `huggingface` and `github` have commits. `web` is a page with no history, such as TREC's files. */
  readonly host: 'huggingface' | 'github' | 'web';
  /** `owner/name`. For `web`, the host name, such as `trec.nist.gov`. */
  readonly repo: string;
  /** A full commit hash: 40 lowercase hexadecimal characters. For `web`, a release label. */
  readonly revision: string;
  /** The SPDX id of the license that covers the text. Any other text keeps the set manifest-only. */
  readonly license: string;
  /** Where the license says so: a page that a person can open. */
  readonly licenseUrl: string;
  /** The credit line, for the notice and for `metadata.attribution`. */
  readonly attribution: string;
}

/** True when the license allows a committed sample (see "Conversion" in the spec). */
export const allowsSample = ({ license }: Dataset): boolean => REDISTRIBUTABLE.test(license);

export function checkDataset(dataset: Dataset): void {
  const bad = (field: string, rule: string, value: unknown): never => {
    throw new TypeError(`dataset.${field} must be ${rule}, got ${describeValue(value)}`);
  };
  const filled = (field: keyof Dataset) => {
    const value: unknown = dataset[field];
    if (typeof value !== 'string' || value.trim() === '') bad(field, 'a nonblank string', value);
  };
  if (!NAME.test(dataset.id)) bad('id', 'lowercase words joined by "-"', dataset.id);
  for (const field of ['name', 'license', 'attribution'] as const) filled(field);
  if (dataset.host !== 'huggingface' && dataset.host !== 'github' && dataset.host !== 'web') {
    bad('host', '"huggingface", "github" or "web"', dataset.host);
  }
  if (dataset.host === 'web') {
    if (!HOSTNAME.test(dataset.repo)) bad('repo', 'a host name', dataset.repo);
    if (!RELEASE.test(dataset.revision)) {
      bad('revision', 'a release label of letters, digits, ".", "_" and "-"', dataset.revision);
    }
  } else {
    if (!REPOSITORY.test(dataset.repo)) bad('repo', '"owner/name"', dataset.repo);
    if (!HEX_40.test(dataset.revision)) {
      bad('revision', 'a full commit hash of 40 hexadecimal characters', dataset.revision);
    }
  }
  if (!/^https:\/\/\S+$/.test(dataset.licenseUrl))
    bad('licenseUrl', 'an https URL', dataset.licenseUrl);
}

/** The provenance that every case of a real fixture carries in `evalCase.metadata`. */
export function provenance(
  dataset: Dataset,
  fields: { group: string; mapping: string } & Metadata,
): Metadata {
  checkDataset(dataset);
  return {
    dataset: dataset.id,
    revision: dataset.revision,
    license: dataset.license,
    attribution: dataset.attribution,
    ...fields,
  };
}
