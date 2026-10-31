// Writes evals/recordings.json from the JSON Lines files of real runs: for each model, the replies of
// its latest completed run with the current prompt. Run it after a real run to refresh the replay.
//
//   node scripts/run-evals.ts openrouter:z-ai/glm-5.3-flash   # real, paid
//   node scripts/record.ts eval-results                        # free
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promptLabel } from '../evals/triage.eval.ts';

interface Event {
  type: string;
  runId: string;
  time: string;
  labels?: Record<string, string>;
  caseId?: string;
  attempt?: number;
  name?: string;
  value?: unknown;
  usage?: { inputTokens?: number; outputTokens?: number };
}

const dir = process.argv[2];
if (!dir) {
  console.error('usage: node scripts/record.ts <dir with .jsonl files>');
  process.exit(2);
}

const runs = readdirSync(dir)
  .filter((file) => file.endsWith('.jsonl'))
  .map((file) =>
    readFileSync(join(dir, file), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Event),
  )
  .filter(
    (events) => events.at(-1)?.type === 'RunCompleted' && events[0]?.labels?.prompt === promptLabel,
  );

const latest = new Map<string, Event[]>();
for (const events of runs) {
  const model = events[0]?.labels?.model;
  const current = model && latest.get(model);
  if (
    model &&
    !model.startsWith('replay:') &&
    (!current || (current[0]?.time ?? '') < (events[0]?.time ?? ''))
  ) {
    latest.set(model, events);
  }
}
if (latest.size === 0) {
  console.error(`no completed run with prompt ${promptLabel} in ${dir}`);
  process.exit(1);
}

const models: Record<string, Record<string, { triage: unknown; usage?: unknown }[]>> = {};
for (const [model, events] of [...latest].sort(([a], [b]) => a.localeCompare(b))) {
  const byCase: Record<string, { triage: unknown; usage?: unknown }[]> = {};
  for (const event of events.filter((e) => e.type === 'Attachment' && e.name === 'triage')) {
    const usage = events.find(
      (e) =>
        e.type === 'TrialCompleted' && e.caseId === event.caseId && e.attempt === event.attempt,
    )?.usage;
    const replies = byCase[event.caseId as string] ?? [];
    replies[(event.attempt as number) - 1] = { triage: event.value, ...(usage && { usage }) };
    byCase[event.caseId as string] = replies;
  }
  models[model] = byCase;
}
writeFileSync(
  new URL('../evals/recordings.json', import.meta.url),
  `${JSON.stringify({ prompt: promptLabel, models }, null, 2)}\n`,
);
console.log(
  `recorded ${latest.size} models with prompt ${promptLabel}: ${[...latest.keys()].join(', ')}`,
);
