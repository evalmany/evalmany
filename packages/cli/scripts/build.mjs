import { execFileSync } from 'node:child_process';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('..', import.meta.url));
const sha = execFileSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], {
  cwd: dir,
  encoding: 'utf8',
}).trim();
if (!/^[a-f0-9]{40}$/.test(sha))
  throw new Error('cannot embed the CLI commit: git did not return a 40-hex SHA');
execFileSync(process.execPath, [join(dir, '../../scripts/build-package.mjs')], {
  cwd: dir,
  stdio: 'inherit',
});
const file = join(dir, 'dist/esm/commands/init/action-commit.js');
const source = readFileSync(file, 'utf8');
const placeholder = '__TRIALKIT_ACTION_COMMIT__';
if (source.split(placeholder).length !== 2)
  throw new Error('CLI action pin placeholder is missing or repeated');
writeFileSync(file, source.replace(placeholder, sha));
copyFileSync(join(dir, '../../spec/report-v1.html'), join(dir, 'dist/esm/render/report-v1.html'));
copyFileSync(
  join(dir, '../../spec/fixtures/cli/help.txt'),
  join(dir, 'dist/esm/commands/cli-help.txt'),
);
copyFileSync(
  join(dir, '../../spec/workflow-template.yml'),
  join(dir, 'dist/esm/commands/init/workflow-template.yml'),
);
