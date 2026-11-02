// The product database. A JSON file (`db.json`) stands in for it: one row for each named config. The
// app reads its config here, so a person can change what the app does without a deploy. Only this
// module knows how the rows are stored.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The row that the app uses. */
export const PRODUCTION = 'production';

/** What a model call needs, and nothing that the code decides. */
export type Config = {
  model: string;
  /** How much the model thinks before it answers: the `reasoning_effort` of the request. */
  effort: 'low' | 'medium' | 'high';
  systemPrompt: string;
  /** The first user message. `{{ticket}}` stands for the text of the ticket. */
  firstPrompt: string;
  /** The JSON Schema of the reply. */
  responseSchema: Record<string, unknown>;
};

const FILE = fileURLToPath(new URL('../db.json', import.meta.url));

/** The config of the row `name`. It reads the file on each call, as a query would. */
export function readConfig(name: string): Config {
  const rows: Record<string, Config> = JSON.parse(readFileSync(FILE, 'utf8'));
  const row = Object.hasOwn(rows, name) ? rows[name] : undefined;
  if (!row) {
    throw new Error(
      `The database has no config "${name}". Its rows: ${Object.keys(rows).join(', ')}.`,
    );
  }
  return row;
}
