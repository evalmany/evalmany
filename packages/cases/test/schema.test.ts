import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { parse as parseToml } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

interface Corpus {
  files: Record<string, { cases?: unknown[]; error?: { reason: string } }>;
}

// The schema is for editors (YAML Language Server, Taplo). It must accept what the readers accept,
// and refuse the shape errors that it can express: the corpus of the readers says which is which.
const spec = fileURLToPath(new URL('../../../spec/', import.meta.url));
const folder = join(spec, 'fixtures/read-case-files');
const schema = JSON.parse(readFileSync(join(spec, 'schemas/cases.schema.json'), 'utf8'));
const corpus: Corpus = JSON.parse(readFileSync(join(folder, 'expected.json'), 'utf8'));

// A reader refuses these for the shape of the document. Another refusal is about the YAML or TOML
// text, the values (a date, `NaN`, a big integer), the depth, or an id that repeats: JSON Schema
// cannot say it, and the description of the schema lists it.
const SHAPE_REASONS = [
  /^cases must be an array$/,
  /^no cases$/,
  /^the document must be a mapping with a cases array$/,
  /^the document has unknown key /,
  /^dataset\.cases\[\d+\]\.input is required$/,
];

/** The parsed TOML with each integer as a number, as the reader makes it. */
function withNumbers(value: unknown): unknown {
  if (typeof value === 'bigint') return Number(value);
  if (Array.isArray(value)) return value.map(withNumbers);
  if (typeof value !== 'object' || value === null || value instanceof Date) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withNumbers(item)]));
}

/** Parse the corpus file without applying the reader's shape rules. */
function documentOf(name: string): unknown {
  const text = readFileSync(join(folder, name), 'utf8');
  if (name.endsWith('.yaml')) return parseYaml(text);
  const options = { integersAsBigInt: true, maxDepth: 4_096, useLegacyDate: true };
  return withNumbers(parseToml(text, options));
}

/** The files that the readers accept (the schema must accept them) or refuse for their shape. */
const rows = Object.entries(corpus.files).flatMap(([name, expected]) => {
  const valid = expected.cases !== undefined;
  const reason = expected.error?.reason ?? '';
  if (valid || SHAPE_REASONS.some((pattern) => pattern.test(reason))) {
    return [{ name, document: documentOf(name), valid, reason }];
  }
  return [];
});

describe('spec/schemas/cases.schema.json', () => {
  const validate = new Ajv2020({ strict: true, allowUnionTypes: true }).compile(schema);

  it.each(rows)('$name: the schema says $valid, as the readers do', ({ document, valid }) => {
    expect(validate(document), JSON.stringify(validate.errors)).toBe(valid);
  });

  it('judges files of both formats, valid and not, and each kind of shape error', () => {
    const kinds = new Set(rows.map(({ name, valid }) => `${name.split('.').pop()} ${valid}`));
    expect([...kinds].sort()).toEqual(['toml false', 'toml true', 'yaml false', 'yaml true']);
    for (const pattern of SHAPE_REASONS) {
      const found = rows.some(({ valid, reason }) => !valid && pattern.test(reason));
      expect(found, String(pattern)).toBe(true);
    }
    expect(rows.some(({ name }) => name === 'valid.yaml')).toBe(true);
    expect(rows.some(({ name }) => name === 'valid.toml')).toBe(true);
  });
});
