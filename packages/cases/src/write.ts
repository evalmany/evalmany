import { extname } from 'node:path';
import { casesFromRows, type EvalCase } from '@trialkit/core';
import { caseRowTooDeep } from '@trialkit/core/internal';
import { canonicalJson, describeValue, errorMessage } from '@trialkit/core/util';
import type * as YAML from 'yaml';
import { createWith } from './create.js';
import { CASE_FILE_TOO_DEEP, optionalParser } from './shared.js';

type YamlModule = typeof YAML;
type Format = 'jsonl' | 'yaml';

const WHO = 'writeCases';
const FORMATS: Record<string, Format> = { '.jsonl': 'jsonl', '.yaml': 'yaml', '.yml': 'yaml' };
const ROW_FIELDS = ['id', 'input', 'expected', 'tags', 'metadata', 'skip', 'xfail'] as const;
// A plain scalar that a reader could take for another type, which the YAML library does not
// quote: a number, a date or a timestamp (which our readers refuse), and the words that YAML 1.1
// reads as booleans.
const AMBIGUOUS = /^(?:[-+]?[.\d].*|y|n|yes|no|on|off|true|false|null|~|<<|=)$/i;

/**
 * Writes cases to a new file, for a person to review. The extension chooses the format: `.yaml`
 * and `.yml` write a YAML 1.2 document with one `cases` array (the YAML parser `yaml` is an
 * optional peer), and `.jsonl` writes one canonical JSON row on each line, ended by `\n`.
 *
 * The rows and the values to be emitted go through `casesFromRows`. A YAML draft must also fit
 * in a case file (at most 64 levels). The whole text is made before the file is: a row that is not
 * valid, or a parser that is missing, leaves no file. The file is created exclusively, so an
 * existing file is never overwritten or extended; the call throws. When the write fails, the file
 * that this call created is deleted, and no other. A draft that is gone already is no failure.
 * When the delete fails for another reason, the call throws an `Error` that names the draft that
 * stays, with the write error as its cause. The directory must exist. The writer keeps null
 * input and leaves out null optional fields, empty `tags` and empty `metadata`.
 */
export async function writeCases(
  path: string,
  rows: readonly EvalCase<unknown, unknown>[],
): Promise<void> {
  await createWith(path, draftText(rows, formatOf(path)), WHO);
}

/** Checks the draft extension and loads the optional YAML writer without opening the draft. */
export function requireCaseWriter(path: string): void {
  if (formatOf(path) === 'yaml') requireYaml();
}

function requireYaml(): YamlModule {
  return optionalParser<YamlModule>(WHO, 'yaml', 'npm i yaml');
}

function formatOf(path: string): Format {
  if (typeof path !== 'string' || path === '') {
    throw new TypeError(`${WHO}: path must be a non-empty string, got ${describeValue(path)}`);
  }
  const extension = extname(path);
  const format = Object.hasOwn(FORMATS, extension) ? FORMATS[extension] : undefined;
  if (format === undefined) {
    throw new TypeError(
      `${WHO}: expected a .yaml, .yml or .jsonl file, got ${describeValue(path)}`,
    );
  }
  return format;
}

/** Validate the whole wire list before emitting either format. */
function draftText(rows: readonly EvalCase<unknown, unknown>[], format: Format): string {
  const source = `${WHO} rows`;
  const lines: string[] = [];
  const wire: Record<string, unknown>[] = [];
  for (const [index, row] of casesFromRows(rows, { source }).entries()) {
    try {
      const text = canonicalJson(plainRow(row));
      wire.push(JSON.parse(text) as Record<string, unknown>);
      if (format === 'jsonl') lines.push(text);
    } catch (error) {
      throw new TypeError(`${source}: row ${index + 1}: ${errorMessage(error)}`, { cause: error });
    }
  }
  casesFromRows(wire, { source });
  if (format === 'jsonl') return `${lines.join('\n')}\n`;
  return yamlDocument(
    wire.map((row, index) => {
      if (caseRowTooDeep(row)) {
        throw new TypeError(`${source}: row ${index + 1}: ${CASE_FILE_TOO_DEEP}`);
      }
      const ordered: Record<string, unknown> = {};
      for (const field of ROW_FIELDS) if (Object.hasOwn(row, field)) ordered[field] = row[field];
      return ordered;
    }),
  );
}

function plainRow(evalCase: EvalCase<unknown, unknown>): Record<string, unknown> {
  const { id, input, expected, tags, metadata, skip, xfail } = evalCase;
  return {
    id,
    input,
    ...(expected !== undefined && { expected }),
    ...(tags !== undefined && tags.length > 0 && { tags: [...tags] }),
    ...(metadata !== undefined && Object.keys(metadata).length > 0 && { metadata }),
    ...(skip !== undefined && { skip }),
    ...(xfail !== undefined && { xfail }),
  };
}

/**
 * A YAML 1.2 document with one `cases` array. An object that appears twice is written twice, never
 * as an alias, and a line is never folded. The library leaves some characters raw inside double
 * quotes (NEL, DEL, the other C1 controls, LS, PS and the byte order mark); another reader would
 * take NEL for a line break and refuse DEL, so `escapeUnsafe` writes them as escapes. The scalars
 * that the library would leave plain, and that a reader could take for another type or cannot
 * hold, are double-quoted, and so is text with several lines that starts with a space or a line
 * break (`needsIndicator`). A whole number that is not a safe integer (2^53 or more) is written in
 * exponent notation: its shortest digits can differ from its exact value (2^60 prints as
 * 1152921504606847000), and the readers refuse an integer that is not exactly a double. Python
 * writes an integer that a double holds exactly as an integer; both readers recover the same value.
 */
function yamlDocument(cases: readonly Record<string, unknown>[]): string {
  const yaml = requireYaml();
  const document = new yaml.Document({ cases }, { aliasDuplicateObjects: false });
  yaml.visit(document, {
    Scalar(_key, node) {
      const { value } = node;
      if (typeof value === 'string' && needsDoubleQuotes(value)) {
        node.type = 'QUOTE_DOUBLE';
      }
      if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) {
        node.format = 'EXP';
      }
    },
  });
  return escapeUnsafe(document.toString({ lineWidth: 0 }));
}

/** True for text that the library would leave plain or in a block, and that must be quoted. */
function needsDoubleQuotes(text: string): boolean {
  return AMBIGUOUS.test(text) || Array.from(text).some(isUnsafe) || needsIndicator(text);
}

/**
 * True for text with several lines that starts with a space or a line break. A block scalar of it
 * needs an indentation indicator, and readers do not agree on that: ruamel.yaml 0.17.11 cannot
 * read the one that it writes, and ruamel.yaml reads a block of only spaces and line breaks
 * without the spaces.
 */
function needsIndicator(text: string): boolean {
  return text.includes('\n') && (text.startsWith(' ') || text.startsWith('\n'));
}

/**
 * Writes each unsafe character that is left in the text as an escape. A string that has one is
 * always double-quoted, so the character is inside double quotes, where an escape is valid.
 */
function escapeUnsafe(text: string): string {
  return Array.from(text, (character) =>
    isUnsafe(character) ? escapeOf(character) : character,
  ).join('');
}

function escapeOf(character: string): string {
  const code = character.codePointAt(0) ?? 0;
  const hex = code.toString(16).toUpperCase();
  return code <= 0xff ? `\\x${hex.padStart(2, '0')}` : `\\u${hex.padStart(4, '0')}`;
}

/**
 * A character that a plain or a block scalar cannot hold safely: a control character, one of the
 * line breaks of YAML 1.1 (NEL, LS, PS), or the byte order mark. A double-quoted scalar escapes it.
 */
function isUnsafe(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return (
    code <= 0x09 ||
    (code >= 0x0b && code <= 0x1f) ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0xfeff ||
    code === 0xfffe ||
    code === 0xffff
  );
}
