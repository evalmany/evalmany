import { sep } from 'node:path';
import { SelectorNames, type Suite } from '@evalmany/core/adapter';
import { relative } from '@evalmany/core/internal/node';

const evalBlocks = new WeakSet<object>();
const byFile = new WeakMap<object, SelectorNames | undefined>();

/** Jest Circus uses a local symbol, not a Symbol.for key or an expect state field. */
function circusState(): Record<string, unknown> | undefined {
  const symbol = Object.getOwnPropertySymbols(globalThis).find(
    (entry) => entry.description === 'JEST_STATE_SYMBOL',
  );
  const state: unknown = symbol === undefined ? undefined : Reflect.get(globalThis, symbol);
  if (state && typeof state === 'object') return state as Record<string, unknown>;
  return undefined;
}

export function jestSelectionActive(): boolean {
  const state = circusState();
  return state?.['testNamePattern'] !== null || state['hasFocusedTests'] !== false;
}

export function rememberEvalBlock(): void {
  const block = circusState()?.['currentDescribeBlock'];
  if (block && typeof block === 'object') evalBlocks.add(block);
}

export function testTarget(
  path: string | undefined,
  current: string | undefined,
  firstCase: string,
): Parameters<Suite['select']>[1] {
  if (!(path && current?.endsWith(` ${firstCase}`))) return undefined;
  const root = circusState()?.['rootDescribeBlock'];
  if (!root || typeof root !== 'object') return undefined;
  if (!byFile.has(root)) byFile.set(root, collect(root));
  const collected = byFile.get(root);
  const file = relative(process.cwd(), path).split(sep).join('/');
  if (!(file && collected)) return undefined;
  const prefix = current.slice(0, -firstCase.length);
  return (caseId) => {
    const name = prefix + caseId;
    const selected = collected.get(caseKey(name));
    if (selected?.identity !== name) return undefined;
    return {
      runner: 'jest',
      file,
      name,
      exact: true,
      ...(selected.count > 1 && { selectorMatches: selected.count }),
    };
  };
}

function childrenOf(value: object): readonly unknown[] | undefined {
  if ('children' in value && Array.isArray(value.children)) return value.children;
  return undefined;
}

function isEntry(
  value: unknown,
): value is { name: string; type: 'describeBlock' | 'test'; mode?: unknown } {
  return (
    !!value &&
    typeof value === 'object' &&
    'name' in value &&
    typeof value.name === 'string' &&
    'type' in value &&
    (value.type === 'describeBlock' || value.type === 'test')
  );
}

function collect(root: object): SelectorNames | undefined {
  const names = new SelectorNames();
  const todo: { block: object; prefix: string }[] = [{ block: root, prefix: '' }];
  for (let next = todo.pop(); next !== undefined; next = todo.pop()) {
    const children = childrenOf(next.block);
    if (!children) return undefined;
    for (const child of children) {
      if (!isEntry(child)) return undefined;
      switch (child.mode) {
        case 'skip':
        case 'todo':
          continue;
      }
      const name = next.prefix + child.name;
      if (child.type === 'describeBlock') todo.push({ block: child, prefix: `${name} ` });
      else addTest(names, name, evalBlocks.has(next.block));
    }
  }
  return names;
}

/** Jest matches names without regard to case; only a test of an eval can be selected. */
function addTest(names: SelectorNames, name: string, inEval: boolean): void {
  names.add(caseKey(name), inEval ? name : undefined);
}

/** Canonicalize code units as Jest's non-Unicode, case-insensitive regular expression does. */
function caseKey(name: string): string {
  return name.replace(/[\s\S]/g, (char) => {
    const upper = char.toUpperCase();
    if (upper.length !== 1 || (char.charCodeAt(0) >= 128 && upper.charCodeAt(0) < 128)) return char;
    return upper;
  });
}
