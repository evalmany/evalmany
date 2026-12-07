import type {
  AttachmentAdded,
  CaseCompleted,
  CheckCompleted,
  Reporter,
  RunCompleted,
  RunStarted,
} from '../events.js';
import { formatLogs, isLogEntry, LOG_ATTACHMENT } from '../logs.js';
import { describeValue } from '../text.js';
import { optionNames, rejectUnknownKeys } from '../validate.js';

const MARK = { pass: '✓', fail: '✗', error: '!', skip: '-', xfail: '·', xpass: '?' } as const;

/** Options of `consoleReporter`. */
export interface ConsoleReporterOptions {
  /** Receives each line of text. Default: `console.log`. */
  write?: ((text: string) => void) | undefined;
  /** Also list passing cases and bounded trial logs (`ctx.log`). Default: false. */
  verbose?: boolean | undefined;
}

const OPTIONS = optionNames<ConsoleReporterOptions>({ write: true, verbose: true });

interface ConsoleRun {
  title: string;
  lines: string[];
  logs: Map<string, Map<number, { name: string; value: unknown }[]>>;
}

/**
 * Prints one summary when a run completes: totals, the cases that did not pass, and the checks.
 * One reporter can serve several runs, also at the same time. `null` or `undefined` for an option
 * means that it is not given. A `write` that is not a function, a `verbose` that is not a boolean,
 * and a key that is not an option throw a `TypeError` when you create the reporter, not at the end
 * of a run.
 */
export function consoleReporter(options?: ConsoleReporterOptions): Reporter {
  const { write, verbose } = checkedOptions(options);
  // biome-ignore lint/suspicious/noConsole: printing is this reporter's job.
  const print = write ?? ((text: string) => console.log(text));
  const runs = new Map<string, ConsoleRun>();

  return {
    onEvent(event) {
      if (event.type === 'RunStarted')
        runs.set(event.runId, { title: title(event), lines: [], logs: new Map() });
      const run = runs.get(event.runId);
      if (!run) return;
      if (verbose && event.type === 'AttachmentAdded') addLog(run, event);
      if (event.type === 'CaseCompleted' && (verbose || event.outcome !== 'pass')) {
        addCase(run, event);
      }
      if (event.type === 'CheckCompleted') run.lines.push(line(event));
      if (event.type === 'RunCompleted') {
        runs.delete(event.runId);
        print(runText(run, event));
      }
    },
  };
}

function runText(run: ConsoleRun, event: RunCompleted): string {
  const { error } = event.summary;
  if (error !== undefined) run.lines.push(`  ! run error (${error.errorClass}): ${error.message}`);
  return [header(run.title, event), ...run.lines].join('\n');
}

function addLog(run: ConsoleRun, event: AttachmentAdded): void {
  if (event.name !== LOG_ATTACHMENT || !isLogEntry(event.value)) return;
  const trials = run.logs.get(event.caseId) ?? new Map();
  const entries = trials.get(event.trial) ?? [];
  entries.push({ name: event.name, value: event.value });
  trials.set(event.trial, entries);
  run.logs.set(event.caseId, trials);
}

function addCase(run: ConsoleRun, event: CaseCompleted): void {
  run.lines.push(line(event));
  for (const [trial, entries] of run.logs.get(event.caseId) ?? []) {
    run.lines.push(...formatLogs(entries).map((text) => `    trial ${trial}: ${text}`));
  }
  run.logs.delete(event.caseId);
}

/** The options of `consoleReporter` with their defaults. Throws a `TypeError` for a wrong value. */
function checkedOptions(options: unknown): {
  write: ((text: string) => void) | undefined;
  verbose: boolean;
} {
  const given = options ?? {};
  rejectUnknownKeys('consoleReporter', given, OPTIONS);
  const { write, verbose } = given;
  if (write != null && typeof write !== 'function') {
    throw new TypeError(`consoleReporter: write must be a function, got ${describeValue(write)}`);
  }
  if (verbose != null && typeof verbose !== 'boolean') {
    throw new TypeError(
      `consoleReporter: verbose must be a boolean, got ${describeValue(verbose)}`,
    );
  }
  return {
    write: write == null ? undefined : (write as (text: string) => void),
    verbose: verbose === true,
  };
}

/** `support-triage [model=…, prompt=…]`: the labels tell runs of one eval apart, for example per model. */
function title({ evalName, labels }: RunStarted): string {
  const pairs = Object.entries(labels).map(([key, value]) => `${key}=${value}`);
  return pairs.length > 0 ? `${evalName} [${pairs.join(', ')}]` : evalName;
}

function header(runTitle: string, { summary, runId }: RunCompleted): string {
  const counts = Object.entries(summary.cases)
    .filter(([, count]) => count > 0)
    .map(([outcome, count]) => `${count} ${outcome}`);
  return `${runTitle}: ${counts.join(', ') || 'no cases'} (run ${runId})`;
}

function line(event: CaseCompleted | CheckCompleted): string {
  const label = event.type === 'CaseCompleted' ? event.caseId : `check "${event.name}"`;
  return `  ${MARK[event.outcome]} ${label}  ${event.outcome}${event.reason ? `  ${event.reason}` : ''}`;
}
