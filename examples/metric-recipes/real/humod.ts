// HUMOD (Merdivan et al.): three human relevance ratings per history/reply pair from Cornell movie
// dialogues. This converter makes a targeted `turn-relevance` fixture: only the rated reply is
// graded, never earlier assistant replies. The repository states no license, and the movie text
// has third-party rights, so the fixture stays manifest-only (NOASSERTION).
//
// A strict blind read (a manual audit outside the repository) found 14 clean fits, 1 ambiguous
// case and 0 clear label conflicts among 15 cases. Drop the ambiguous dialogue 7711, whose "I'm
// goin'" can be an in-context leave-taking. Keep only unanimous 5 and unanimous 1; the wider 4–5 /
// 1–2 rule failed on an on-topic negative. Before exclusion there are 868 true / 882 false pairs;
// the original one-per-history cap leaves 859 true / 689 false. The conversation contract needs
// user context before every assistant reply. Drop complete histories that begin with the rated
// reply's speaker rather than inventing context or trimming them: 420 true / 417 false after the
// manual exclusion, leaving 448 true / 464 false (48.4% / 47.3% dropped). This is not a large
// label-specific imbalance, but excludes assistant-led exchanges. The capped pool is then
// 442 true / 363 false, preferring true then false by seeded rank within each label.
// These labels concern relevance, not facts or movie/domain independence. Do not use the synthetic
// Label column or the different User_Reply. The history, not the rated pair, is the split unit.
//
// Run: node examples/metric-recipes/real/humod.ts [--cache DIR] [--check] [--rewrite-manifest]
import { readFile } from 'node:fs/promises';
import type { Conversation } from '@trialkit/judge';
import type { RecipeCase, Split } from '../recipes.ts';
import { runConverter } from './shared/cli.ts';
import type { BuildContext, Converter, FixtureSpec } from './shared/converter.ts';
import { parseCsv } from './shared/csv.ts';
import { type Dataset, provenance } from './shared/dataset.ts';
import type { Rerun } from './shared/earlier.ts';
import { sha256 } from './shared/hash.ts';
import { evidenceFits, MAX_EVIDENCE_BYTES, rankOf, SEED } from './shared/selection.ts';
import { NO_STRATUM } from './strata.ts';
import { type Stratified, selectBalanced } from './support.ts';

const REVISION = '505c393e95a06f79ceb42522772e29a7ea986172';
const RECIPE = 'turn-relevance';
const MAPPING = 'humod-turn-relevance@1';
const SELECTION = { dataset: 'humod', recipe: RECIPE, seed: SEED };
const RUBRIC =
  'Assess only whether the target reply addresses the active user exchange in the supplied history. Do not grade preceding assistant replies, factual correctness or the movie.';

/** No license is stated for HUMOD or its Cornell movie-dialogue text. */
export const HUMOD: Dataset = {
  id: 'humod',
  name: 'HUMOD human-rated movie dialogues',
  host: 'github',
  repo: 'erincmer/HUMOD',
  revision: REVISION,
  license: 'NOASSERTION',
  licenseUrl: `https://github.com/erincmer/HUMOD/tree/${REVISION}`,
  attribution:
    'E. Merdivan, D. Singh, S. Hanke, J. Kropf, A. Holzinger and M. Geist, HUMOD (2020); dialogue text from the Cornell Movie-Dialogs Corpus (Danescu-Niculescu-Mizil and Lee, 2011), with rights retained by its authors',
};

export const HUMOD_FILE = {
  path: 'HUMOD_Dataset.TXT',
  sha256: 'a880ccd71f5e0aad8661803586e9c9bb3734495bde59716928fd2ecf3b81cfa5',
} as const;

export interface HumodRow {
  readonly id: string;
  readonly history: string;
  readonly reply: string;
  readonly group: string;
  readonly label: boolean;
}

export interface HumodParsed {
  readonly rows: HumodRow[];
  readonly dropped: {
    otherRatings: number;
    ambiguous: number;
    missingInitialUser: { true: number; false: number };
    bytes: number;
  };
}

interface Rating {
  readonly history: string;
  readonly reply: string;
  readonly score: number;
}

/** The SHA-256 of the whitespace-normalized complete source history, with its speakers intact. */
export const humodGroup = (history: string): string => sha256(history.replace(/\s+/g, ' ').trim());

/** Speaker markers are structural. Every other character, including trailing spaces, is retained. */
export function humodConversation(row: HumodRow): {
  seed: Conversation;
  complete: Conversation;
  target: string;
} {
  const replyMarker = /^Speaker ([12]): ?/.exec(row.reply);
  if (replyMarker === null) throw new TypeError(`HUMOD ${row.id} reply has no speaker marker`);
  const replySpeaker = replyMarker[1];
  const markers = [...row.history.matchAll(/Speaker ([12]): ?/g)];
  if (markers.length === 0 || markers[0]?.index !== 0) {
    throw new TypeError(`HUMOD ${row.id} history has no initial speaker marker`);
  }
  const turns: Conversation['turns'] = markers.map((marker, index) => ({
    id: `humod-${row.id}-history-${index + 1}`,
    role: marker[1] === replySpeaker ? 'assistant' : 'user',
    content: row.history.slice((marker.index ?? 0) + marker[0].length, markers[index + 1]?.index),
  }));
  const target = `humod-${row.id}-reply`;
  return {
    seed: { turns },
    complete: {
      turns: [
        ...turns,
        { id: target, role: 'assistant', content: row.reply.slice(replyMarker[0].length) },
      ],
    },
    target,
  };
}

/** The three source rows of each pair, grouped before applying any label rule. */
function ratingsOf(text: string): Map<string, Rating[]> {
  const [header = [], ...table] = parseCsv(text, '\t');
  const column = (name: string) => {
    const index = header.indexOf(name);
    if (index < 0) throw new TypeError(`HUMOD has no column ${name}`);
    return index;
  };
  const idAt = column('Dialogue_ID');
  const historyAt = column('Dialogue_Context');
  const replyAt = column('Reply');
  const scoreAt = column('User_Relevance_Score');
  const byId = new Map<string, Rating[]>();
  for (const [index, fields] of table.entries()) {
    const id = fields[idAt];
    const history = fields[historyAt];
    const reply = fields[replyAt];
    const rawScore = fields[scoreAt];
    if (
      id === undefined ||
      !/^\d+$/.test(id) ||
      history === undefined ||
      reply === undefined ||
      rawScore === undefined ||
      !/^[1-5]$/.test(rawScore)
    ) {
      throw new TypeError(
        `HUMOD row ${index + 1} needs a dialogue id, history, reply and rating 1 to 5`,
      );
    }
    byId.set(id, [...(byId.get(id) ?? []), { history, reply, score: Number(rawScore) }]);
  }
  return byId;
}

function unanimousLabel(id: string, ratings: readonly Rating[]): boolean | undefined {
  if (ratings.length !== 3) {
    throw new TypeError(`HUMOD ${id} needs three ratings, got ${ratings.length}`);
  }
  if (ratings.every(({ score }) => score === 5)) return true;
  if (ratings.every(({ score }) => score === 1)) return false;
  return undefined;
}

function consistentPair(id: string, ratings: readonly Rating[]): Rating {
  const first = ratings[0];
  if (first === undefined) throw new Error(`HUMOD ${id} has no first rating`);
  if (ratings.some(({ history, reply }) => history !== first.history || reply !== first.reply)) {
    throw new TypeError(`HUMOD ${id} ratings have different histories or replies`);
  }
  return first;
}

/** Three ratings of one identical pair, with only unanimous extremes retained. */
export function humodRows(text: string): HumodParsed {
  const rows: HumodRow[] = [];
  const dropped: HumodParsed['dropped'] = {
    otherRatings: 0,
    ambiguous: 0,
    missingInitialUser: { true: 0, false: 0 },
    bytes: 0,
  };
  for (const [id, ratings] of ratingsOf(text)) {
    const label = unanimousLabel(id, ratings);
    if (label === undefined) {
      dropped.otherRatings += 1;
      continue;
    }
    const first = consistentPair(id, ratings);
    if (id === '7711') {
      dropped.ambiguous += 1;
      continue;
    }
    const row = {
      id,
      history: first.history,
      reply: first.reply,
      group: humodGroup(first.history),
      label,
    };
    const { complete } = humodConversation(row);
    if (complete.turns[0]?.role === 'assistant') {
      dropped.missingInitialUser[label ? 'true' : 'false'] += 1;
      continue;
    }
    if (!evidenceFits(complete.turns.map(({ content }) => content))) {
      dropped.bytes += 1;
      continue;
    }
    rows.push(row);
  }
  return { rows, dropped };
}

/** One item of each history: true first, then false, each label in seeded hash order. */
export function humodPool(rows: readonly HumodRow[]): Stratified<HumodRow>[] {
  const ranked = rows
    .map((row) => ({ row, rank: rankOf(SELECTION, `humod-${row.id}`) }))
    .sort((a, b) => Number(b.row.label) - Number(a.row.label) || (a.rank < b.rank ? -1 : 1));
  const seen = new Set<string>();
  return ranked.flatMap(({ row }) => {
    if (seen.has(row.group)) return [];
    seen.add(row.group);
    return [
      {
        id: `humod-${row.id}`,
        group: row.group,
        label: row.label,
        stratum: NO_STRATUM,
        value: row,
      },
    ];
  });
}

/** The input is the complete history; only the appended, human-rated reply is the target. */
export function humodCase(row: HumodRow, split: Split, mapping: string = MAPPING): RecipeCase {
  const { seed, complete, target } = humodConversation(row);
  return {
    evalCase: {
      id: `humod-${row.id}`,
      input: { conversation: seed, targetTurnId: target },
      tags: [HUMOD.id, String(row.label)],
      metadata: provenance(HUMOD, {
        group: row.group,
        mapping,
        dialogueId: row.id,
        ratings: row.label ? '5,5,5' : '1,1,1',
      }),
    },
    output: { conversation: complete },
    label: row.label,
    rationale: `All three human relevance ratings of the targeted reply are ${row.label ? '5' : '1'}, mapped to ${row.label}. The source Label and User_Reply fields are not used.`,
    split,
  };
}

/** Group-isolated development and holdout cases from the strict, history-capped pool. */
export function humodFixture(
  parsed: HumodParsed,
  rerun: Rerun<Readonly<Record<Split, number>>> = {
    mapping: MAPPING,
    perLabel: { development: 20, holdout: 75 },
  },
): FixtureSpec {
  const { mapping, perLabel } = rerun;
  const pool = humodPool(parsed.rows);
  const picked = selectBalanced(SELECTION, pool, {
    perLabel: {
      development: { true: perLabel.development, false: perLabel.development },
      holdout: { true: perLabel.holdout, false: perLabel.holdout },
    },
    capPerGroup: 1,
  });
  return {
    recipe: RECIPE,
    rubric: RUBRIC,
    mapping,
    rules: {
      redistribution: 'manifest-only: no stated license; third-party Cornell movie-dialogue text',
      language: 'English benchmark',
      ratings:
        'three rows per Dialogue_ID; retained ratings must have identical Dialogue_Context and Reply',
      label:
        'User_Relevance_Score [5,5,5] -> true; [1,1,1] -> false; all other scores dropped; never use Label or User_Reply',
      excludedDialogueIds: ['7711'],
      historyFilter:
        'drop a complete history whose first speaker is the rated reply speaker: every assistant turn needs preceding user context; do not invent context or trim the history',
      target:
        'reply speaker maps to assistant, the other speaker to user; strip structural speaker markers only; append Reply and target that turn, never preceding replies',
      group:
        'sha256 of the whitespace-normalized complete source Dialogue_Context, including speaker markers',
      cap: 'one per history over both labels; true first, then false, in seeded hash rank within each label',
      independence: 'history groups, not movie or domain independence',
      perLabel,
      beforeHistoryFilter: {
        true:
          parsed.rows.filter(({ label }) => label).length + parsed.dropped.missingInitialUser.true,
        false:
          parsed.rows.filter(({ label }) => !label).length +
          parsed.dropped.missingInitialUser.false,
      },
      eligible: {
        true: parsed.rows.filter(({ label }) => label).length,
        false: parsed.rows.filter(({ label }) => !label).length,
      },
      capped: {
        true: pool.filter(({ label }) => label === true).length,
        false: pool.filter(({ label }) => label === false).length,
      },
      dropped: parsed.dropped,
      limits: { evidenceBytes: MAX_EVIDENCE_BYTES },
    },
    cases: (['development', 'holdout'] as const).flatMap((split) =>
      picked[split].map(({ value }) => humodCase(value, split, mapping)),
    ),
  };
}

/** The rows of the pinned file that carry one unanimous extreme. */
export async function humodParsed(context: BuildContext): Promise<HumodParsed> {
  const { file } = await context.download(HUMOD, HUMOD_FILE.path, HUMOD_FILE.sha256);
  return humodRows(await readFile(file, 'utf8'));
}

export const humodConverter: Converter = {
  name: 'humod',
  datasets: [HUMOD],
  async build(context): Promise<FixtureSpec[]> {
    return [humodFixture(await humodParsed(context))];
  },
};

if (import.meta.main) await runConverter(humodConverter, process.argv.slice(2));
