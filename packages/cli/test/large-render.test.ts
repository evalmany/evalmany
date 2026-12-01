import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/cli/large-render.json', import.meta.url), 'utf8'),
) as {
  tableRows: number;
  caseRows: number;
  tableHeader: string;
  detailHeading: string;
  omission: string;
};
const documentUrl = new URL('../dist/esm/render/document.js', import.meta.url).href;
const cliUrl = new URL('../dist/esm/index.js', import.meta.url).href;
const history = new URL('../../../spec/fixtures/cli/histories/gate/base.jsonl', import.meta.url);

function smallStack(program: string): void {
  const child = spawnSync(
    process.execPath,
    ['--stack-size=256', '--input-type=module', '-e', program],
    {
      encoding: 'utf8',
    },
  );
  expect(child.status, child.stderr).toBe(0);
  expect(child.stdout.trim()).toBe('ok');
}

describe('large report rendering', () => {
  it('writes a large text table on a small stack', () => {
    smallStack(`
      import { writeText } from ${JSON.stringify(documentUrl)};
      const text = writeText([{type:'table', header:[${JSON.stringify(fixture.tableHeader)}], align:['left'], rows:Array.from({length:${fixture.tableRows}}, () => ['x'])}]);
      if (!text.startsWith('Value\\n-----\\n') || text.split('\\n').length !== ${fixture.tableRows + 3}) throw new Error('missing table content');
      console.log('ok');
    `);
  });

  it('writes bounded Markdown case details on a small stack', () => {
    smallStack(`
      import { readHistory, summarizeHistory, renderReport } from ${JSON.stringify(cliUrl)};
      const history = await readHistory([${JSON.stringify(fileURLToPath(history))}]);
      const run = history.runs[0];
      const record = run.cases[0];
      const cases = Array.from({length:${fixture.caseRows}}, (_, i) => ({...record, caseId:'c'+i}));
      const summary = summarizeHistory([{...run, cases}], {k:[1]});
      const text = renderReport(summary, 'markdown');
      if (!text.includes(${JSON.stringify(fixture.detailHeading)}) || !text.includes(${JSON.stringify(fixture.omission)})) throw new Error('missing bounded case details');
      console.log('ok');
    `);
  });
});
