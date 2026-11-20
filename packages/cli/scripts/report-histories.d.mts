export interface ReportRow {
  args: readonly string[];
  runs: readonly unknown[];
}

export interface Io {
  stdout(text: string): void;
  stderr(text: string): void;
}

export function historyFiles(row: ReportRow): Map<string, unknown[]>;

export function runReport(
  row: ReportRow,
  main: (argv: readonly string[], io: Io) => Promise<number>,
): Promise<{ code: number; stdout: string; stderr: string }>;
