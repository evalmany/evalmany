import { addCounts } from '../model/counts.js';
import type { CaseRecord } from '../read/types.js';

const MAX_COMMAND_BYTES = 4096;
type Target = NonNullable<CaseRecord['test']>;
type Case = Pick<CaseRecord, 'outcome' | 'test'>;
interface NameMatch {
  requested: number;
  total: number;
  other: number;
}

export function rerunHint(cases: readonly Case[] | ReadonlyMap<string, Case>): string {
  const group = testGroup(cases.values());
  if (!group) return '';
  const { target, names } = group;
  const command = runnerCommand(target, names.keys());
  if (!command || Buffer.byteLength(command) > MAX_COMMAND_BYTES) return '';
  const other = otherMatches(cases.values(), target, names);
  if (other === undefined) return '';
  const notice = other
    ? `also reruns: ${other} other recorded test${other === 1 ? '' : 's'} with the same name\n`
    : '';
  return `Rerun failed or errored cases (POSIX shell):\n${notice}${command}\n`;
}

function testGroup(cases: Iterable<Case>) {
  let target: CaseRecord['test'];
  let size = 0;
  const names = new Map<string, NameMatch>();
  for (const { outcome, test } of cases) {
    if (outcome !== 'fail' && outcome !== 'error') continue;
    if (!compatible(test, target)) return undefined;
    const name = selector(test);
    if (name === undefined) return undefined;
    target ??= test;
    const match = names.get(name) ?? { requested: 0, total: 0, other: 0 };
    if (!match.requested) {
      size += name.length + 1;
      names.set(name, match);
    }
    if (size > MAX_COMMAND_BYTES) return undefined;
    match.requested++;
    match.total = Math.max(match.total, test.selectorMatches ?? 1);
  }
  return target && { target, names };
}

function otherMatches(
  cases: Iterable<Case>,
  target: Target,
  names: ReadonlyMap<string, NameMatch>,
): number | undefined {
  const filter = target.runner === 'vitest' ? target.file.toLowerCase() : undefined;
  for (const { outcome, test } of cases) {
    if (outcome === 'fail' || outcome === 'error' || test?.runner !== target.runner) continue;
    const match = names.get(selector(test) ?? '');
    if (!match) continue;
    if (test.file === target.file) match.other++;
    else if (filter !== undefined && test.file.toLowerCase().includes(filter)) return undefined;
  }
  let total = 0;
  for (const match of names.values())
    total = addCounts(
      'other rerun tests',
      total,
      Math.max(match.other, match.total - match.requested),
    );
  return total;
}

function compatible(
  test: CaseRecord['test'],
  target: CaseRecord['test'],
): test is NonNullable<CaseRecord['test']> {
  return (
    test !== undefined &&
    (!target || (target.runner === test.runner && target.file === test.file)) &&
    test.file.length <= MAX_COMMAND_BYTES &&
    !/^(?:[/\\]|[A-Za-z]:)/.test(test.file) &&
    printable(test.file) &&
    printable(test.name)
  );
}

function selector({ runner, name, exact, ancestors, file }: Target): string | undefined {
  if (runner === 'vitest') return name;
  if (runner === 'jest') return exact === true ? name : undefined;
  if (runner === 'pytest') return name;
  if (!ancestors?.length || /[[\]{}()?*\\]/.test(file)) return undefined;
  const parts = [...ancestors, name];
  if (parts.some((part) => !part || part.includes(' > ') || !printable(part))) return undefined;
  return parts.join(' ').trim() || undefined;
}

function runnerCommand(
  { runner, file }: NonNullable<CaseRecord['test']>,
  names: Iterable<string>,
): string {
  const path = posix(`./${file}`);
  if (runner === 'pytest') {
    const args: string[] = [];
    const prefix = `${file}::`;
    for (const name of names) {
      if (!name.startsWith(prefix) || name.length <= prefix.length) return '';
      args.push(posix(argumentPath(name)));
    }
    return `python -m pytest ${args.join(' ')}`;
  }
  const alternatives = Array.from(names, (name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = posix(`^(?:${alternatives.join('|')})$`);
  if (runner === 'vitest') return `npx vitest run ${path} -t ${pattern}`;
  if (runner === 'jest') return `npx jest --runTestsByPath ${path} -t ${pattern}`;
  return `node --test --test-name-pattern=${pattern} ${path}`;
}

function argumentPath(value: string): string {
  return /^[-@]/.test(value) ? `./${value}` : value;
}

function posix(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function printable(value: string): boolean {
  // Do not emit terminal controls or a command that requires more than one line.
  return !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(value);
}
