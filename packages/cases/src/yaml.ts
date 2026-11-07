import type { EvalCase } from '@trialkit/core';
import type * as YAML from 'yaml';
import {
  CASE_FILE_TOO_DEEP,
  casesFromDocument,
  MAX_CASE_FILE_DEPTH,
  optionalParser,
  problem,
  readCaseText,
} from './shared.js';

type YamlModule = typeof YAML;

const TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?: ?(?:Z|[+-]\d{2}(?::?\d{2})?))?)?$/;
const INTEGER = /^[+-]?(?:0[xX][0-9a-fA-F]+|0[oO][0-7]+|[0-9]+)$/;

/** Reads one YAML case file with the YAML 1.2 core schema. */
export function readYamlCases(path: string): EvalCase<unknown, unknown>[] {
  const text = readCaseText('readYamlCases', path);
  const yaml = optionalParser<YamlModule>('readYamlCases', 'yaml', 'npm i yaml');
  const lineCounter = new yaml.LineCounter();
  const documents = parseYamlDocuments(text, yaml, lineCounter, path);
  const document = yamlSingleDocument(documents, path, lineCounter);
  const root = yamlRoot(document, yaml, path);

  // Check parsed nodes before YAML's recursive `toJS` reaches an over-deep document.
  validateYamlNode(root, yaml, lineCounter, path);
  const casesPair = yamlCasesPair(root, yaml, lineCounter, path);
  const rows = yamlCaseRows(casesPair.value, casesPair.key, yaml, lineCounter, path);
  const lines = rows.items.map((row) => nodeLine(row as YAML.Node, lineCounter));
  return casesFromDocument(document.toJS(), path, lines);
}

function parseYamlDocuments(
  text: string,
  yaml: YamlModule,
  lineCounter: YAML.LineCounter,
  path: string,
): YAML.Document.Parsed[] | YAML.EmptyStream {
  try {
    return yaml.parseAllDocuments(text, {
      lineCounter,
      schema: 'core',
      strict: true,
      uniqueKeys: true,
      version: '1.2',
    });
  } catch (error) {
    throw problem(path, parserLine(error), yamlThrownReason(error));
  }
}

function yamlThrownReason(error: unknown): string {
  return error instanceof RangeError ? CASE_FILE_TOO_DEEP : 'invalid YAML document';
}

function yamlSingleDocument(
  documents: YAML.Document.Parsed[] | YAML.EmptyStream,
  path: string,
  lineCounter: YAML.LineCounter,
): YAML.Document.Parsed {
  for (const document of documents) assertYamlDocument(document, path);
  if (documents.length > 1) {
    throw problem(path, nodeLine(documents[1], lineCounter), 'YAML file must contain one document');
  }
  const document = documents[0];
  if (document === undefined) {
    throw problem(path, 1, 'the document must be a mapping with a cases array');
  }
  return document;
}

function assertYamlDocument(document: YAML.Document.Parsed, path: string): void {
  const parseError = document.errors[0];
  if (parseError !== undefined) {
    throw problem(path, parserLine(parseError), yamlParseErrorReason(parseError.code));
  }
  const warning = document.warnings[0];
  if (warning !== undefined) {
    throw problem(path, parserLine(warning), yamlWarningReason(warning.code));
  }
}

function yamlParseErrorReason(code: string): string {
  if (code === 'DUPLICATE_KEY') return 'YAML mapping keys must be unique';
  if (code === 'RESOURCE_EXHAUSTION') return CASE_FILE_TOO_DEEP;
  return 'invalid YAML document';
}

function yamlWarningReason(code: string): string {
  return code === 'TAG_RESOLVE_FAILED' ? 'YAML tags are not supported' : 'invalid YAML document';
}

function yamlRoot(document: YAML.Document.Parsed, yaml: YamlModule, path: string): YAML.YAMLMap {
  const root = document.contents;
  if (!yaml.isMap(root)) {
    throw problem(path, 1, 'the document must be a mapping with a cases array');
  }
  return root;
}

interface UnknownYamlKey {
  line: number;
  name: string;
}

function yamlCasesPair(
  root: YAML.YAMLMap,
  yaml: YamlModule,
  lineCounter: YAML.LineCounter,
  path: string,
): YAML.Pair {
  let casesPair: YAML.Pair | undefined;
  let unknownKey: UnknownYamlKey | undefined;
  for (const pair of root.items) {
    const key = yamlMappingKey(pair.key, yaml, lineCounter, path);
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

function yamlMappingKey(
  key: unknown,
  yaml: YamlModule,
  lineCounter: YAML.LineCounter,
  path: string,
): string {
  if (!yaml.isScalar(key) || typeof key.value !== 'string') {
    throw problem(path, nodeLine(key, lineCounter), 'YAML mapping keys must be strings');
  }
  return key.value;
}

function yamlCaseRows(
  value: unknown,
  key: unknown,
  yaml: YamlModule,
  lineCounter: YAML.LineCounter,
  path: string,
): YAML.YAMLSeq {
  if (!yaml.isSeq(value)) {
    throw problem(path, nodeLine(key, lineCounter), 'cases must be an array');
  }
  return value;
}

interface PendingYamlNode {
  depth: number;
  mappingKey: boolean;
  node: YAML.Node | null | undefined;
}

function validateYamlNode(
  node: YAML.Node | null | undefined,
  yaml: YamlModule,
  lineCounter: YAML.LineCounter,
  path: string,
): void {
  const pending: PendingYamlNode[] = [{ depth: 1, mappingKey: false, node }];
  while (pending.length > 0) {
    const item = pending.pop();
    if (item === undefined) continue;
    const current = item.node;
    if (current === null || current === undefined) continue;
    validateYamlItem(item, current, yaml, lineCounter, path, pending);
  }
}

function validateYamlItem(
  item: PendingYamlNode,
  node: YAML.Node,
  yaml: YamlModule,
  lineCounter: YAML.LineCounter,
  path: string,
  pending: PendingYamlNode[],
): void {
  if (item.mappingKey) assertYamlMappingKey(node, yaml, lineCounter, path);
  assertAllowedYamlNode(node, yaml, lineCounter, path);
  if (yaml.isMap(node)) {
    assertYamlDepth(node, item.depth, lineCounter, path);
    enqueueYamlMap(node, item.depth + 1, pending);
    return;
  }
  if (yaml.isSeq(node)) {
    assertYamlDepth(node, item.depth, lineCounter, path);
    enqueueYamlSequence(node, item.depth + 1, pending);
    return;
  }
  assertYamlScalar(node, yaml, lineCounter, path);
}

function assertYamlMappingKey(
  node: YAML.Node,
  yaml: YamlModule,
  lineCounter: YAML.LineCounter,
  path: string,
): void {
  if (!yaml.isScalar(node) || typeof node.value !== 'string') {
    throw problem(path, nodeLine(node, lineCounter), 'YAML mapping keys must be strings');
  }
}

function assertAllowedYamlNode(
  node: YAML.Node,
  yaml: YamlModule,
  lineCounter: YAML.LineCounter,
  path: string,
): void {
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

function assertYamlDepth(
  node: YAML.Node,
  depth: number,
  lineCounter: YAML.LineCounter,
  path: string,
): void {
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

function assertYamlScalar(
  node: YAML.Node,
  yaml: YamlModule,
  lineCounter: YAML.LineCounter,
  path: string,
): void {
  if (!yaml.isScalar(node)) return;
  const reason = yamlScalarProblem(node);
  if (reason !== undefined) throw problem(path, nodeLine(node, lineCounter), reason);
}

function yamlScalarProblem(node: YAML.Scalar): string | undefined {
  if (typeof node.value === 'number' && !Number.isFinite(node.value)) {
    return 'YAML non-finite numbers are not supported';
  }
  if (typeof node.value === 'string' && node.type === 'PLAIN' && TIMESTAMP.test(node.value)) {
    return 'YAML timestamps are not supported';
  }
  if (inexactInteger(node)) return 'integer is not exactly a double';
  return undefined;
}

function inexactInteger(node: { source?: string; value: unknown }): boolean {
  if (
    typeof node.value !== 'number' ||
    !Number.isFinite(node.value) ||
    !Number.isInteger(node.value)
  ) {
    return false;
  }
  const source = node.source;
  if (source === undefined || !INTEGER.test(source)) return false;
  const negative = source.startsWith('-');
  const digits = source.replace(/^[+-]/, '');
  const integer = BigInt(digits);
  return (negative ? -integer : integer) !== BigInt(node.value);
}

function parserLine(value: unknown): number {
  if (typeof value !== 'object' || value === null || !('linePos' in value)) return 1;
  const { linePos } = value;
  if (Array.isArray(linePos) && linePos[0] !== undefined) return linePos[0].line;
  return 1;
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
