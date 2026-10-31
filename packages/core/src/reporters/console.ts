import type {
  CaseCompleted,
  CheckCompleted,
  Reporter,
  RunCompleted,
  RunStarted,
} from '../events.js';

const MARK = { pass: '✓', fail: '✗', error: '!', skip: '-', xfail: '·', xpass: '?' } as const;

export interface ConsoleReporterOptions {
  /** Default: `console.log`. */
  write?: (text: string) => void;
  /** Also list the cases that passed. Default: false. */
  verbose?: boolean;
}

/**
 * Prints one summary when a run completes: totals, the cases that did not pass, and the checks.
 * One reporter can serve several runs, also at the same time.
 */
export function consoleReporter({ write, verbose = false }: ConsoleReporterOptions = {}): Reporter {
  // biome-ignore lint/suspicious/noConsole: printing is this reporter's job.
  const print = write ?? ((text: string) => console.log(text));
  const runs = new Map<string, { title: string; lines: string[] }>();

  return {
    onEvent(event) {
      if (event.type === 'RunStarted') runs.set(event.runId, { title: title(event), lines: [] });
      const run = runs.get(event.runId);
      if (!run) return;
      if (event.type === 'CaseCompleted' && (verbose || event.outcome !== 'pass'))
        run.lines.push(line(event));
      if (event.type === 'CheckCompleted') run.lines.push(line(event));
      if (event.type === 'RunCompleted') {
        runs.delete(event.runId);
        print([header(run.title, event), ...run.lines].join('\n'));
      }
    },
  };
}

/** `support-triage [model=…, prompt=…]`: the labels tell runs of one eval apart, for example per model. */
function title({ evalName, labels }: RunStarted): string {
  const pairs = Object.entries(labels).map(([key, value]) => `${key}=${value}`);
  return pairs.length > 0 ? `${evalName} [${pairs.join(', ')}]` : evalName;
}

function header(title: string, { summary, runId }: RunCompleted): string {
  const counts = Object.entries(summary.cases)
    .filter(([, count]) => count > 0)
    .map(([outcome, count]) => `${count} ${outcome}`);
  return `${title}: ${counts.join(', ') || 'no cases'} (run ${runId})`;
}

function line(event: CaseCompleted | CheckCompleted): string {
  const label = event.type === 'CaseCompleted' ? event.caseId : `check "${event.name}"`;
  return `  ${MARK[event.outcome]} ${label}  ${event.outcome}${event.reason ? `  ${event.reason}` : ''}`;
}
