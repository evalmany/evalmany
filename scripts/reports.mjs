// Generates documentation reports between these Markdown markers:
//
//   <!-- report:start support-triage -->
//   ...generated `trialkit report` or `trialkit compare` output...
//   <!-- report:end -->
//
// The marker name selects history and grouping from REPORTS.
// GitHub shows Markdown; the site adds an HTML frame for reports (site/scripts/report-pages.mjs).
//
//   node scripts/reports.mjs            # write the blocks that are out of date (pnpm docs:reports)
//   node scripts/reports.mjs --check    # list them, and exit with code 1 when there is one
//
// Change the history, not the generated block. Run `pnpm build`, then this script.
// Biome formats each block. `pnpm check:docs` rejects stale blocks.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { formatWithBiome } from './format-with-biome.mjs';

export const repoRoot = join(import.meta.dirname, '..');

/**
 * `history` and `by` select a report. `command: 'compare'` selects base/head histories instead.
 * The key is the name that a `report:start` marker uses.
 */
export const REPORTS = {
  'support-triage': { history: 'examples/support-triage/history-sample', by: 'model,prompt' },
  'compare-models': { history: 'examples/compare-models/history/compare-classify', by: 'model' },
  'compare-models-routing': { history: 'examples/compare-models/history/routing', by: 'model' },
  'config-from-db': { history: 'examples/config-from-db/history', by: 'config,configName' },
  'compare-models-live': {
    command: 'compare',
    base: 'examples/compare-models/history/compare-classify/z-ai-glm-5.3-flash/compare-classify.22dda106-96fa-4aae-a9d9-7a511a9088a0.jsonl',
    head: 'examples/compare-models/history/compare-classify/inclusionai-ling-3.0-flash/compare-classify.228174ab-dead-47ac-9b6a-153dab3347f0.jsonl',
    by: '',
  },
  'config-from-db-promotion': {
    command: 'compare',
    base: 'examples/config-from-db/history/ticket-category.e81bb33f-e10b-45ed-b49e-3da2bb2d39c5.jsonl',
    head: 'examples/config-from-db/history/ticket-category.f6552169-59ac-4fa4-ba1b-5d2e6f4b6c04.jsonl',
    by: 'config',
    baseConfig: 'sha256:e45aace9b6d9',
    headConfig: 'sha256:3224dc6fbb33',
  },
  'pr-regression': {
    command: 'compare',
    base: 'examples/history/outcomes/base',
    head: 'examples/history/outcomes/regression',
    by: 'model',
  },
  'pr-provider-outage': {
    command: 'compare',
    base: 'examples/history/outcomes/base',
    head: 'examples/history/outcomes/provider-outage',
    by: 'model',
  },
  'pr-replay-miss': {
    command: 'compare',
    base: 'examples/history/outcomes/base',
    head: 'examples/history/outcomes/replay-miss',
    by: 'model',
  },
};

const cli = join(repoRoot, 'packages', 'cli', 'dist', 'esm', 'bin.js');

/** `report:start <name>` or `report:end`, alone on a line. */
const MARKER = /^<!-- report:(start|end)(?: (\S+))? -->\s*$/;
const MARKER_LIKE = /^<!--\s*report\b/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING = /^(#{1,6})[ \t]/;

/** The arguments of `trialkit` that make the report `name` in `format` (`html` or `markdown`). */
export function reportArgs(name, format) {
  const { command = 'report', history, base, head, by, baseConfig, headConfig } = REPORTS[name];
  const byArgs = by === '' ? ['--by='] : ['--by', by];
  if (command === 'compare') {
    if (format === 'html') throw new Error(`the comparison "${name}" has no HTML format`);
    return [
      'compare',
      base,
      head,
      ...byArgs,
      ...(baseConfig === undefined ? [] : ['--base-config', baseConfig]),
      ...(headConfig === undefined ? [] : ['--head-config', headConfig]),
      '--format',
      format,
      '--fail-on-regression',
    ];
  }
  return ['report', history, ...byArgs, ...(format === 'html' ? [] : ['--format', format])];
}

/**
 * Runs the built CLI for `name` and returns what it writes. A comparison can fail its gate and
 * still produce a valid comment. With `out`, the command writes its file there instead.
 */
export function runReport(name, { format = 'markdown', out } = {}) {
  if (!existsSync(cli)) throw new Error(`${relative(repoRoot, cli)} is missing: run "pnpm build"`);
  const args = reportArgs(name, format);
  try {
    if (REPORTS[name].command === 'compare') return runComparison(args, format, out);
    return execFileSync(
      process.execPath,
      [cli, ...args, ...(out === undefined ? [] : ['--out', out])],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    );
  } catch (error) {
    throw new Error(`the report "${name}" failed: ${error.message}`, { cause: error });
  }
}

/** Exit 1 is publishable only when cases were compared and the comparison failed its gate. */
function runComparison(args, format, out) {
  const dir = mkdtempSync(join(tmpdir(), 'trialkit-doc-compare-'));
  const file = join(dir, 'comparison.md');
  try {
    let exitError;
    try {
      execFileSync(process.execPath, [cli, ...args, '--out', file], {
        cwd: repoRoot,
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      if (error.status !== 1 || !existsSync(file)) throw error;
      exitError = error;
    }
    const output = readFileSync(file, 'utf8');
    if (exitError && !comparedGateFailure(output, format)) throw exitError;
    if (out === undefined) return output;
    writeFileSync(out, output);
    return '';
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function comparedGateFailure(output, format) {
  if (format === 'json') {
    const comparison = JSON.parse(output);
    return comparison.failed === true && comparison.coverage.compared > 0;
  }
  return (
    /^Total coverage: [1-9]\d* of \d+ baseline cases compared\b/m.test(output) &&
    /^[1-9]\d* evals? compared; [1-9]\d* series failed the gate:/m.test(output)
  );
}

const opensFence = (mark) => mark && !(mark[1][0] === '`' && mark[2].includes('`'));
const closesFence = (mark, fence) =>
  mark?.[1][0] === fence.char && mark[1].length >= fence.size && !mark[2].trim();

/**
 * The lines of a text that are not in a fenced code block, as `{ line, number, start, next, heading }`:
 * the text and the number of the line, its offset and the offset of the next line, and the depth of
 * the heading that the line is, if it is one.
 */
function* proseLines(text) {
  let fence;
  let offset = 0;
  for (const [index, line] of text.split('\n').entries()) {
    const start = offset;
    offset += line.length + 1;
    const mark = FENCE.exec(line);
    if (fence) {
      if (closesFence(mark, fence)) fence = undefined;
    } else if (opensFence(mark)) {
      fence = { char: mark[1][0], size: mark[1].length };
    } else {
      const heading = HEADING.exec(line)?.[1].length;
      yield { line, number: index + 1, start, next: offset, heading };
    }
  }
}

/** `{ kind, name }` of a marker line, `undefined` for any other line. It throws for a bad marker. */
function parseMarker(line, where) {
  const marker = MARKER.exec(line);
  if (!marker) {
    if (MARKER_LIKE.test(line)) throw new Error(`${where}: this is not a valid report marker`);
    return undefined;
  }
  const [, kind, name] = marker;
  if (kind === 'end' && name) throw new Error(`${where}: report:end takes no name`);
  if (kind === 'start' && !name) throw new Error(`${where}: report:start needs a report name`);
  if (kind === 'start' && !Object.hasOwn(REPORTS, name)) {
    const known = Object.keys(REPORTS).join(', ');
    throw new Error(`${where}: unknown report "${name}" (known: ${known})`);
  }
  return { kind, name };
}

/**
 * The blocks of a Markdown text, in order. A block is `{ name, line, depth, from, to, end }`:
 * the name of its report, the line of its start marker, the depth of the heading that it sits
 * under (1 for the title), the offsets of its content (`from` to `to`), and the offset where its
 * end marker ends. A marker in a fenced code block is an example, not a marker. It throws for a
 * marker that is not valid, with the file and the line.
 */
export function findBlocks(text, file) {
  const blocks = [];
  let open;
  let depth = 1;
  for (const { line, number, start, next, heading } of proseLines(text)) {
    if (heading && !open) depth = heading;
    const where = `${file}:${number}`;
    const marker = parseMarker(line, where);
    if (marker?.kind === 'start') {
      if (open) throw new Error(`${where}: report:start inside the block of line ${open.line}`);
      open = { name: marker.name, line: number, depth, from: next };
    } else if (marker) {
      if (!open) throw new Error(`${where}: report:end has no report:start`);
      blocks.push({ ...open, to: start, end: start + line.trimEnd().length });
      open = undefined;
    }
  }
  if (open) throw new Error(`${file}:${open.line}: report "${open.name}" has no report:end`);
  return blocks;
}

/**
 * Moves the headings of a Markdown text `by` levels down. The report starts at `##`, and a block
 * under a `##` heading of a doc must start at `###`.
 */
export function shiftHeadings(text, by) {
  return text.replace(/^#{1,6}(?=[ \t])/gm, (marks) => {
    if (marks.length + by > 6)
      throw new RangeError(`the heading "${marks}" cannot move ${by} down`);
    return '#'.repeat(marks.length + by);
  });
}

/**
 * The report without its `Source JSONL for run <id>: <path>` lines. The CLI writes one for each run,
 * so that a reader of a CI comment can find the file. In a doc they are a line of ids for each run,
 * and the block already names the history.
 */
export function withoutSourceLines(markdown) {
  return markdown.replace(/^Source JSONL for run \S+: .*(?:\r?\n){1,2}/gm, '');
}

/**
 * The content of a report or comparison block under a heading `depth` levels deep in `file`.
 * Reports omit their source lines. Comparisons keep the complete comment. Both move headings
 * below the heading of the block and use the Markdown format of `file`.
 */
export function renderBlock(name, depth, file, markdown = runReport(name)) {
  const command = `trialkit ${reportArgs(name, 'markdown').join(' ')}`;
  const report = REPORTS[name];
  const comparison = report.command === 'compare';
  const source = comparison ? `${report.base} and ${report.head}` : report.history;
  const text = [
    `<!-- Written by pnpm docs:reports from ${source}. Do not edit it: change the history. -->`,
    '',
    `The output of \`${command}\`${comparison ? '' : ', without its `Source JSONL` lines'}:`,
    '',
    shiftHeadings(comparison ? markdown : withoutSourceLines(markdown), depth - 1),
  ].join('\n');
  return formatWithBiome(text, file);
}

/**
 * The text with the content of each block made again, the blocks, and the blocks that this changed.
 * `render(name, depth, file)` gives the content of a block, and ends with a newline.
 */
export function updateReports(text, file, render) {
  const blocks = findBlocks(text, file);
  const stale = [];
  let out = '';
  let at = 0;
  for (const block of blocks) {
    const content = `\n${render(block.name, block.depth, file)}\n`;
    if (content !== text.slice(block.from, block.to)) stale.push(block);
    out += text.slice(at, block.from) + content;
    at = block.to;
  }
  return { text: out + text.slice(at), blocks, stale };
}

/** `render` for `updateReports`, with one CLI invocation for each report or comparison. */
function renderer() {
  const outputs = new Map();
  return (name, depth, file) => {
    if (!outputs.has(name)) outputs.set(name, runReport(name));
    return renderBlock(name, depth, file, outputs.get(name));
  };
}

/** The Markdown files of the repository: tracked, or new and not ignored. */
function markdownFiles(root) {
  const listed = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*.md'],
    { cwd: root, encoding: 'utf8' },
  );
  return listed.split('\0').filter((file) => file && existsSync(join(root, file)));
}

/**
 * Makes the blocks of the Markdown files current, and with `write`, writes the files that change.
 * It returns `stale` (a `file:line: report "name"` for each block that was out of date) and
 * `problems`: a marker that is not valid, and a report that no file shows.
 */
export function refreshReports({
  write = false,
  render = renderer(),
  root = repoRoot,
  files = markdownFiles(root),
} = {}) {
  const stale = [];
  const problems = [];
  const shown = new Set();
  for (const file of files) {
    const text = readFileSync(join(root, file), 'utf8');
    try {
      const updated = updateReports(text, file, render);
      for (const block of updated.stale)
        stale.push(`${file}:${block.line}: report "${block.name}"`);
      for (const block of updated.blocks) shown.add(block.name);
      if (write && updated.stale.length > 0) writeFileSync(join(root, file), updated.text);
    } catch (error) {
      problems.push(error.message);
    }
  }
  for (const name of Object.keys(REPORTS)) {
    if (!shown.has(name)) problems.push(`scripts/reports.mjs: no file shows the report "${name}"`);
  }
  return { stale, problems };
}

/** The problems with the blocks of the repository, for `pnpm check:docs`. Empty when all is current. */
export function reportProblems() {
  const { stale, problems } = refreshReports();
  return [...problems, ...stale.map((block) => `${block} is out of date: run pnpm docs:reports`)];
}

if (import.meta.main) {
  const check = process.argv.includes('--check');
  const { stale, problems } = refreshReports({ write: !check });
  for (const block of stale) console.log(`${check ? '✗' : '↻'} ${block}`);
  for (const problem of problems) console.log(`✗ ${problem}`);
  if (stale.length + problems.length === 0) console.log('✓ every report block is current');
  process.exitCode = problems.length > 0 || (check && stale.length > 0) ? 1 : 0;
}
