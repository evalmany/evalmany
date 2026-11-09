// Checks that the docs name what the repository contains. It catches a new package, fixture, event,
// top-level directory or check step that nobody documented, and a report block (see reports.mjs)
// that nobody refreshed after its history changed. It also fails for a data file of `examples/` or
// `spec/` that holds a path of a local machine (see local-paths.mjs). It does not check prose;
// AGENTS.md lists which docs to update when a file changes.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { comparisonProblems } from './comparison.mjs';
import { localPathProblems } from './local-paths.mjs';
import { reportProblems } from './reports.mjs';

const read = (path) => readFileSync(path, 'utf8');
const list = (dir) => (existsSync(dir) ? readdirSync(dir) : []);
const problems = [];
const expect = (ok, problem) => ok || problems.push(problem);

const contributing = read('CONTRIBUTING.md');
const design = read('docs/design.md');
const specReadme = read('spec/README.md');
const agents = read('AGENTS.md');
const designPackages = design.slice(
  design.indexOf('## 5. Architecture'),
  design.indexOf('## 6. Core API'),
);

// A row of a package table in design §5 starts with the name of the package. (A search of the whole
// section would find `trialkit`, the name of the CLI, in any line.)
const listed = (name) =>
  designPackages
    .split(/\r?\n/)
    .some((line) =>
      new RegExp(`^\\|\\s*\`?${name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}\`?\\s*\\|`).test(line),
    );

// Each TypeScript package: its own README, and a line in the design's package list.
for (const dir of list('packages')) {
  const { name } = JSON.parse(read(join('packages', dir, 'package.json')));
  const own = join('packages', dir, 'README.md');
  const title = existsSync(own) ? read(own).split(/\r?\n/, 1)[0] : undefined;
  expect(title === `# ${name}`, `${own}: missing, or its title is not "# ${name}"`);
  expect(listed(name), `docs/design.md §5: package list has no line for ${name}`);
}

// Each Python distribution: a line in the design's package list.
for (const dir of list('python')) {
  const pyproject = read(join('python', dir, 'pyproject.toml'));
  const name = /^name = "([^"]+)"/m.exec(pyproject)?.[1];
  expect(name && listed(name), `docs/design.md §5: package list has no line for ${name}`);
}

// Each spec file: named in spec/README.md.
for (const dir of ['fixtures', 'schemas', 'judge-templates', 'generation-templates']) {
  for (const file of list(join('spec', dir))) {
    expect(specReadme.includes(file), `spec/README.md: does not name ${dir}/${file}`);
  }
}

// Each event type: in the JSON Schema and in the design's event table.
const events = read('packages/core/src/events.ts');
const schema = read('spec/schemas/events.schema.json');
for (const [, type] of events.matchAll(/type: '(\w+)';/g)) {
  expect(
    schema.includes(`"const": "${type}"`),
    `spec/schemas/events.schema.json: no ${type} event`,
  );
  expect(
    new RegExp(`\\|\\s*\`?${type}\`?\\s*\\|`).test(design),
    `docs/design.md §11: event table has no ${type}`,
  );
}

// Each top-level directory: in the layout table of CONTRIBUTING.md and in AGENTS.md.
for (const dir of ['packages', 'python', 'spec', 'fixtures', 'examples', 'scripts', 'docs']) {
  expect(contributing.includes(`| \`${dir}/\``), `CONTRIBUTING.md: layout table has no ${dir}/`);
  expect(agents.includes(`${dir}/`), `AGENTS.md: does not mention ${dir}/`);
}

// Each step of `pnpm check`: in the check table of CONTRIBUTING.md.
const { scripts } = JSON.parse(read('package.json'));
for (const [, step] of scripts.check.matchAll(/pnpm ([\w:-]+)/g)) {
  expect(contributing.includes(`| ${step} `), `CONTRIBUTING.md: check table has no ${step} step`);
}

// Each report block that a doc shows: the text that `trialkit report` writes now (needs `pnpm build`).
problems.push(...reportProblems());
problems.push(...comparisonProblems());

// Each JSON and JSON Lines file of examples/ and spec/: no path of the machine that made it.
problems.push(...localPathProblems());

for (const problem of problems) console.log(`✗ ${problem}`);
if (problems.length === 0) {
  console.log('✓ docs name every package, spec file, event, directory and check step');
  console.log('✓ every report block is current');
  console.log('✓ the comparison block and page are current');
  console.log('✓ no data file of the examples and the spec names a local path');
}
process.exitCode = problems.length > 0 ? 1 : 0;
