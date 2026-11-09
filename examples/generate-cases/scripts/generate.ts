// Drafts cases from seeds.jsonl with a fake model and writes them to a new YAML file for review.
// No model, no API key and no network call. Needs Node.js 22.23.4 or later: it runs TypeScript.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { draftCases } from '../src/draft.ts';

const folder = mkdtempSync(join(tmpdir(), 'trialkit-draft-'));
const { path, result } = await draftCases(folder);

console.log(`${result.rows.length} new cases, ${result.discarded} repeated an existing case`);
console.log(`draft: ${path}`);
console.log(readFileSync(path, 'utf8'));
