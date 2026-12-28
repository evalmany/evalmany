import { errorMessage, isPlainObject } from '@evalmany/core/util';
import { type Project, readInitText, runners, workflowPath } from '../init/detect.js';
import { SYNTAXES } from '../init/options.js';
import { type FilePlan, scripts as initScripts } from '../init/plan.js';
import { ownsWorkflow, workflowStatus } from '../init/workflow.js';
import { planInit } from '../init.js';
import { NODE_TEST_REPORT, NODE_TEST_TAP_FLAGS } from '../node-test-report.js';
import type { Io } from '../output.js';
import { type Check, passed, problem } from './check.js';

/**
 * A node:test project: `ok` only when `eval` is exactly a script that `init` writes, which writes the
 * TAP file at the path that the workflow reads. Any other script may be fine, but doctor cannot tell.
 */
export function checkNodeTestReport(p: Project): Check | undefined {
  if (!runners(p).includes('node-test')) return undefined;
  const scripts = p.packageJson['scripts'];
  const script = isPlainObject(scripts) ? scripts['eval'] : undefined;
  if (typeof script !== 'string')
    return problem(
      'warn',
      'node-test-report',
      'package.json has no eval script',
      'run evalmany init to add one',
    );
  if (
    SYNTAXES.some(
      (syntax) => initScripts('node-test', syntax, p.packageJson['type'])['eval'] === script,
    )
  )
    return passed('node-test-report', `scripts.eval is the script that init writes`);
  return problem(
    'warn',
    'node-test-report',
    `scripts.eval differs from the one init writes; it must write the TAP report to ${NODE_TEST_REPORT}`,
    `put ${NODE_TEST_TAP_FLAGS} before the test paths in scripts.eval`,
  );
}

/** A workflow that init wrote for this project is what `init --dry-run --yes` would write now. */
export async function checkWorkflow(p: Project, dir: string, io: Io): Promise<Check | undefined> {
  const path = workflowPath(p);
  const where = dir === '.' ? '' : ` --dir ${JSON.stringify(dir)}`;
  let row: FilePlan | undefined;
  try {
    const text = readInitText(path);
    // Only init's own marker and project line say that init wrote it. Any other file is the user's.
    if (text === undefined || workflowStatus(text) === 'unrecognized' || !ownsWorkflow(text, p))
      return undefined;
    const { files } = await planInit(
      p,
      { dir, install: false, dryRun: true, force: false, yes: true },
      io,
    );
    row = files.find((file) => file.path === path);
  } catch (error) {
    return problem(
      'warn',
      'workflow',
      `cannot compare the workflow with init: ${errorMessage(error)}`,
      `run evalmany init --dry-run${where} to see why`,
    );
  }
  if (row?.action === 'unchanged') return passed('workflow', `${row.display} is up to date`);
  return problem(
    'warn',
    'workflow',
    `${row?.display ?? path} differs from what evalmany init writes now`,
    `evalmany init --dry-run${where} shows the change; evalmany init --force${where} applies it, replaces changed package.json scripts and keeps your eval file`,
  );
}
