import type { CaseCompleted, CheckCompleted, Reporter, RunCompleted } from '../events.js';

const MARK = { pass: '✓', fail: '✗', error: '!', skip: '-', xfail: '·', xpass: '?' } as const;

export interface ConsoleReporterOptions {
  /** Default: `console.log`. */
  write?: (text: string) => void;
  /** Also list the cases that passed. Default: false. */
  verbose?: boolean;
}

/** Prints one summary when the run completes: totals, the cases that did not pass, and the checks. */
export function consoleReporter({ write, verbose = false }: ConsoleReporterOptions = {}): Reporter {
  // biome-ignore lint/suspicious/noConsole: printing is this reporter's job.
  const print = write ?? ((text: string) => console.log(text));
  let evalName = 'eval';
  const lines: string[] = [];

  return {
    onEvent(event) {
      if (event.type === 'RunStarted') evalName = event.evalName;
      if (event.type === 'CaseCompleted' && (verbose || event.outcome !== 'pass'))
        lines.push(line(event));
      if (event.type === 'CheckCompleted') lines.push(line(event));
      if (event.type === 'RunCompleted') print([header(evalName, event), ...lines].join('\n'));
    },
  };
}

function header(evalName: string, { summary, runId }: RunCompleted): string {
  const counts = Object.entries(summary.cases)
    .filter(([, count]) => count > 0)
    .map(([outcome, count]) => `${count} ${outcome}`);
  return `${evalName}: ${counts.join(', ') || 'no cases'} (run ${runId})`;
}

function line(event: CaseCompleted | CheckCompleted): string {
  const label = event.type === 'CaseCompleted' ? event.caseId : `check "${event.name}"`;
  return `  ${MARK[event.outcome]} ${label}  ${event.outcome}${event.reason ? `  ${event.reason}` : ''}`;
}
