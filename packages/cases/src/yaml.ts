import type { EvalCase } from '@evalmany/core';
import { MAX_CASE_FILE_DEPTH } from '@evalmany/core/internal';
import type * as YAML from 'yaml';
import {
  CASE_FILE_TOO_DEEP,
  casesFromDocument,
  optionalParser,
  problem,
  readCaseText,
} from './shared.js';

type YamlModule = typeof YAML;

interface YamlContext {
  yaml: YamlModule;
  lineCounter: YAML.LineCounter;
  path: string;
  text: string;
  /** What the document must be: the message for an empty one or a root that is no mapping. */
  mustBe: string;
}

/** A document that passed the rules of every YAML file, before a reader checks what it holds. */
interface YamlFile {
  document: YAML.Document.Parsed;
  root: YAML.YAMLMap;
  context: YamlContext;
}

class YamlDirectiveError extends TypeError {}

const TIMESTAMP = /^[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(?:$|[Tt \t])/;
const INTEGER = /^[+-]?(?:0[xX][0-9a-fA-F]+|0[oO][0-7]+|[0-9]+)$/;

/** Reads one YAML case file with the YAML 1.2 core schema. */
export function readYamlCases<I = unknown, E = unknown>(path: string): EvalCase<I, E>[] {
  const { document, root, context } = parseYamlFile(
    'readYamlCases',
    path,
    'a mapping with a cases array',
  );
  const { yaml, lineCounter } = context;
  const { value } = yamlCasesPair(root, context);
  // A `cases` value that is not a sequence has no row lines: `casesFromRows` refuses it.
  const lines = yaml.isSeq(value)
    ? value.items.map((row) => nodeLine(row as YAML.Node, lineCounter))
    : undefined;
  return casesFromDocument<I, E>(document.toJS(), path, lines);
}

/**
 * Reads one YAML file whose root is a mapping, and returns the mapping as plain data. The file
 * follows the rules of the case files: the YAML 1.2 core schema, one document, unique string keys,
 * no alias, tag, timestamp, non-finite number or integer that a double cannot hold, and at most 64
 * levels. A problem is a `TypeError` with `<path>:<line>: <reason>`.
 */
export function readYamlMapping(path: string): Record<string, unknown> {
  return parseYamlFile('readYamlMapping', path, 'a mapping').document.toJS();
}

/** The steps that each reader takes first. `reader` is the name that its messages show. */
function parseYamlFile(reader: string, path: string, mustBe: string): YamlFile {
  const raw = readCaseText(reader, path);
  const yaml = optionalParser<YamlModule>(reader, 'yaml', 'npm i yaml');
  const text = yamlSource(raw, path);
  const lineCounter = new yaml.LineCounter();
  const context = { yaml, lineCounter, path, text, mustBe };
  const documents = parseYamlDocuments(text, context);
  const document = yamlSingleDocument(documents, context);
  const root = yamlRoot(document, context);

  // Check parsed nodes before YAML's recursive `toJS` reaches an over-deep document.
  validateYamlNode(root, context);
  return { document, root, context };
}

function yamlSource(raw: string, path: string): string {
  // The UTF-8 reader has already consumed one initial BOM.
  if (raw.startsWith('\ufeff')) {
    throw problem(path, 1, 'YAML has more than one leading UTF-8 BOM; remove the extra BOM');
  }
  const text = raw.replaceAll('\r\n', '\n');
  let sourceLine = 1;
  for (const character of text) {
    assertYamlCharacter(character.codePointAt(0) as number, sourceLine, path);
    if (character === '\n') sourceLine++;
  }
  return text;
}

function assertYamlCharacter(code: number, line: number, path: string): void {
  if (code === 13) throw problem(path, line, 'YAML CR-only line breaks are not supported');
  if (
    (code < 32 && code !== 10) ||
    (code >= 127 && code <= 159) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0xfffe ||
    code === 0xffff
  ) {
    throw problem(
      path,
      line,
      'YAML raw control and Unicode line-break characters are not supported',
    );
  }
}

function parseYamlDocuments(text: string, context: YamlContext): YAML.Document.Parsed[] {
  const { yaml, lineCounter, path } = context;
  try {
    const parser = new yaml.Parser(lineCounter.addNewLine);
    const composer = new yaml.Composer({
      schema: 'core',
      strict: true,
      uniqueKeys: true,
      version: '1.2',
    });
    return Array.from(composer.compose(checkedYamlTokens(parser.parse(text), context)));
  } catch (error) {
    if (error instanceof YamlDirectiveError) throw error;
    throw problem(path, parserLine(error, lineCounter, text), yamlThrownReason(error));
  }
}

function* checkedYamlTokens(
  tokens: Iterable<YAML.CST.Token>,
  { path, lineCounter }: YamlContext,
): Iterable<YAML.CST.Token> {
  let bomEnd = -1;
  for (const token of tokens) {
    if (token.type === 'byte-order-mark') bomEnd = token.offset + token.source.length;
    if (token.type === 'directive') {
      const line = lineCounter.linePos(token.offset).line;
      if (bomEnd === token.offset) {
        throw new YamlDirectiveError(
          `${path}:${line}: YAML directives cannot start with a UTF-8 BOM here`,
        );
      }
      const version = /^%YAML[ \t]+([^ #]+)/.exec(token.source)?.[1];
      if (version !== undefined && version !== '1.2') {
        throw new YamlDirectiveError(`${path}:${line}: only YAML 1.2 is supported`);
      }
    }
    yield token;
  }
}

function yamlThrownReason(error: unknown): string {
  return error instanceof RangeError && /(?:call stack|recursion)/i.test(error.message)
    ? CASE_FILE_TOO_DEEP
    : 'invalid YAML document';
}

function yamlSingleDocument(
  documents: YAML.Document.Parsed[],
  context: YamlContext,
): YAML.Document.Parsed {
  const { path, lineCounter, mustBe, yaml, text } = context;
  const [document, second] = documents;
  if (document === undefined) {
    throw problem(path, 1, `the document must be ${mustBe}`);
  }
  const parseError =
    second === undefined
      ? document.errors[0]
      : document.errors.find(
          ({ code, pos }) => code !== 'DUPLICATE_KEY' && pos[0] < second.range[0],
        );
  if (parseError !== undefined) {
    const firstText = second === undefined ? text : text.slice(0, second.range[0]);
    if (invalidCodePoint(yaml, firstText)) throw problem(path, 1, 'invalid YAML document');
    throw problem(
      path,
      parserLine(parseError, lineCounter, text),
      yamlParseErrorReason(parseError),
    );
  }
  if (second !== undefined) {
    throw problem(path, nodeLine(second, lineCounter), 'YAML file must contain one document');
  }
  const warning = document.warnings[0];
  if (warning !== undefined) {
    throw problem(path, parserLine(warning, lineCounter), yamlWarningReason(warning.code));
  }
  return document;
}

function yamlParseErrorReason({ code, message }: { code: string; message: string }): string {
  if (code === 'DUPLICATE_KEY') return 'YAML mapping keys must be unique';
  if (code === 'RESOURCE_EXHAUSTION' && /(?:call stack|recursion)/i.test(message))
    return CASE_FILE_TOO_DEEP;
  return 'invalid YAML document';
}

/** Older parsers report out-of-range escapes as resource exhaustion at a different token. */
function invalidCodePoint(yaml: YamlModule, text: string): boolean {
  for (const token of new yaml.Lexer().lex(text)) {
    if (!token.startsWith('"')) continue;
    for (const escapeMatch of token.matchAll(/\\(?:U([0-9a-fA-F]{8})|[\s\S])/g)) {
      const digits = escapeMatch[1];
      if (digits !== undefined && Number.parseInt(digits, 16) > 0x10ffff) return true;
    }
  }
  return false;
}

function yamlWarningReason(code: string): string {
  return code === 'TAG_RESOLVE_FAILED' ? 'YAML tags are not supported' : 'invalid YAML document';
}

function yamlRoot(
  document: YAML.Document.Parsed,
  { yaml, path, mustBe }: YamlContext,
): YAML.YAMLMap {
  const root = document.contents;
  if (!yaml.isMap(root)) {
    throw problem(path, 1, `the document must be ${mustBe}`);
  }
  return root;
}

interface UnknownYamlKey {
  line: number;
  name: string;
}

function yamlCasesPair(root: YAML.YAMLMap, context: YamlContext): YAML.Pair {
  const { path, lineCounter } = context;
  let casesPair: YAML.Pair | undefined;
  let unknownKey: UnknownYamlKey | undefined;
  for (const pair of root.items) {
    const key = yamlMappingKey(pair.key, context);
    if (key === 'cases') {
      casesPair = pair;
    } else if (unknownKey === undefined) {
      unknownKey = { line: nodeLine(pair.key, lineCounter), name: key };
    }
  }
  if (casesPair === undefined) {
    throw problem(path, 1, 'the document must be a mapping with a cases array');
  }
  if (unknownKey !== undefined) {
    throw problem(
      path,
      unknownKey.line,
      `the document has unknown key ${JSON.stringify(unknownKey.name)}`,
    );
  }
  return casesPair;
}

function yamlMappingKey(key: unknown, context: YamlContext): string {
  const { yaml, lineCounter, path } = context;
  if (!yaml.isScalar(key) || typeof key.value !== 'string') {
    throw problem(path, nodeLine(key, lineCounter), 'YAML mapping keys must be strings');
  }
  return key.value;
}

interface PendingYamlNode {
  depth: number;
  mappingKey: boolean;
  node: YAML.Node | null | undefined;
}

function validateYamlNode(node: YAML.Node | null | undefined, context: YamlContext): void {
  const pending: PendingYamlNode[] = [{ depth: 1, mappingKey: false, node }];
  while (pending.length > 0) {
    const item = pending.pop();
    if (item === undefined) continue;
    const current = item.node;
    if (current === null || current === undefined) continue;
    validateYamlItem(item, current, context, pending);
  }
}

function validateYamlItem(
  item: PendingYamlNode,
  node: YAML.Node,
  context: YamlContext,
  pending: PendingYamlNode[],
): void {
  const { yaml } = context;
  if (item.mappingKey) assertYamlMappingKey(node, context);
  assertAllowedYamlNode(node, context);
  if (yaml.isMap(node)) {
    assertYamlDepth(node, item.depth, context);
    enqueueYamlMap(node, item.depth + 1, pending);
    return;
  }
  if (yaml.isSeq(node)) {
    assertYamlDepth(node, item.depth, context);
    enqueueYamlSequence(node, item.depth + 1, pending);
    return;
  }
  assertYamlScalar(node, context);
}

function assertYamlMappingKey(node: YAML.Node, context: YamlContext): void {
  const { yaml, lineCounter, path } = context;
  if (!yaml.isScalar(node) || typeof node.value !== 'string') {
    throw problem(path, nodeLine(node, lineCounter), 'YAML mapping keys must be strings');
  }
}

function assertAllowedYamlNode(node: YAML.Node, context: YamlContext): void {
  const { yaml, lineCounter, path } = context;
  if (yaml.isAlias(node)) {
    throw problem(path, nodeLine(node, lineCounter), 'YAML aliases are not supported');
  }
  const { tag } = node;
  if (tag === undefined) return;
  throw problem(path, nodeLine(node, lineCounter), yamlTagProblem(tag));
}

function yamlTagProblem(tag: string): string {
  if (tag.endsWith(':timestamp')) return 'YAML timestamps are not supported';
  if (tag.endsWith(':binary')) return 'YAML binary values are not supported';
  if (tag.endsWith(':set')) return 'YAML sets are not supported';
  return 'YAML tags are not supported';
}

function assertYamlDepth(node: YAML.Node, depth: number, { lineCounter, path }: YamlContext): void {
  if (depth > MAX_CASE_FILE_DEPTH) {
    throw problem(path, nodeLine(node, lineCounter), CASE_FILE_TOO_DEEP);
  }
}

function enqueueYamlMap(node: YAML.YAMLMap, depth: number, pending: PendingYamlNode[]): void {
  for (let index = node.items.length - 1; index >= 0; index--) {
    const pair = node.items[index];
    if (pair === undefined) continue;
    enqueueYamlPair(pair, depth, pending);
  }
}

function enqueueYamlPair(pair: YAML.Pair, depth: number, pending: PendingYamlNode[]): void {
  pending.push({ depth, mappingKey: false, node: pair.value as YAML.Node | null });
  pending.push({ depth, mappingKey: true, node: pair.key as YAML.Node | null });
}

function enqueueYamlSequence(node: YAML.YAMLSeq, depth: number, pending: PendingYamlNode[]): void {
  for (let index = node.items.length - 1; index >= 0; index--) {
    pending.push({ depth, mappingKey: false, node: node.items[index] as YAML.Node | null });
  }
}

function assertYamlScalar(node: YAML.Node, context: YamlContext): void {
  const { yaml, lineCounter, path } = context;
  if (!yaml.isScalar(node)) return;
  const reason = yamlScalarProblem(node);
  if (reason !== undefined) throw problem(path, nodeLine(node, lineCounter), reason);
}

function yamlScalarProblem(node: YAML.Scalar): string | undefined {
  if (typeof node.value === 'string' && !node.value.isWellFormed()) {
    return 'a string has a lone surrogate';
  }
  if (inexactInteger(node)) return 'integer is not exactly a double';
  if (typeof node.value === 'number' && !Number.isFinite(node.value)) {
    return 'YAML non-finite numbers are not supported';
  }
  if (typeof node.value === 'string' && node.type === 'PLAIN' && TIMESTAMP.test(node.value)) {
    return 'YAML timestamps are not supported';
  }
  return undefined;
}

function inexactInteger(node: { source?: string; value: unknown }): boolean {
  if (
    typeof node.value !== 'number' ||
    (Number.isFinite(node.value) && !Number.isInteger(node.value))
  ) {
    return false;
  }
  const source = node.source;
  if (source === undefined || !INTEGER.test(source)) return false;
  if (!Number.isFinite(node.value)) return true;
  const negative = source.startsWith('-');
  const digits = source.replace(/^[+-]/, '');
  const integer = BigInt(digits);
  return (negative ? -integer : integer) !== BigInt(node.value);
}

function parserLine(value: unknown, lineCounter: YAML.LineCounter, text?: string): number {
  if (typeof value !== 'object' || value === null || !('pos' in value)) return 1;
  const { pos } = value;
  if (!Array.isArray(pos) || typeof pos[0] !== 'number' || pos[0] < 0) return 1;
  const line = Math.max(1, lineCounter.linePos(pos[0]).line);
  return missingQuotedScalarBlankLine(value, text, line) ? Math.max(1, line - 1) : line;
}

function missingQuotedScalarBlankLine(
  value: object,
  text: string | undefined,
  line: number,
): boolean {
  if (text === undefined || !('code' in value) || value.code !== 'MISSING_CHAR') return false;
  return text.split('\n')[line - 1]?.trim() === '';
}

function nodeLine(node: unknown, lineCounter: YAML.LineCounter): number {
  if (
    typeof node !== 'object' ||
    node === null ||
    !('range' in node) ||
    !Array.isArray(node.range)
  ) {
    return 1;
  }
  const offset = node.range[0];
  if (typeof offset !== 'number') return 1;
  const { line } = lineCounter.linePos(offset);
  return line === 0 ? 1 : line;
}
