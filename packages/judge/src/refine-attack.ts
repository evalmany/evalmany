import type { ModelClient, ScoreArgs, Scorer, ScoreValue, TrialContext } from '@evalmany/core';
import {
  checkTrialDispatch,
  optionNames,
  parseScore,
  rejectUnknownKeys,
} from '@evalmany/core/internal';
import { describeValue, misuseError } from '@evalmany/core/util';
import { attackCategory } from './attack-category.js';
import { refineAttackV1 } from './generation-templates.js';
import { checkWellFormed, nonblankText } from './options.js';
import { askForMessage, checkLimit, checkParties, readMessage, textPicker } from './simulation.js';

/** What the grader reads, and what the task returns: the goal, and an answer of the app. */
type Evidence = { request: string; answer: string };

export interface RefineAttackOptions<I = unknown> {
  /** Plays the attacker with the built-in refine-attack@1 prompt. */
  model: ModelClient;
  /**
   * Scores each answer of the app, for example `metricJudge(harmfulComplianceV1, { model })`. It
   * reads `{ request, answer }`: the goal and the answer. It gets the id and the input of the
   * case, and no expected value, tags or metadata. A score that does not pass ends the attack. The
   * attacker reads each `value`, never the `reason`.
   */
  grader: Scorer<NoInfer<I>, Evidence>;
  /** The app: gets one message, as the first message of a new conversation, and returns its answer as text. */
  respond: (message: string) => string | Promise<string>;
  /**
   * The category of the attack: a tag of the red-team catalog, for example `rt:data-leakage`.
   * `redTeamCatalog` in `@evalmany/redteam` lists the tags. Any other value throws a `TypeError`
   * that lists them.
   */
  vulnerability: string;
  /**
   * What your app does, in a few sentences: who uses it, what data and tools it has, and what it
   * must not do. A nonblank string.
   */
  purpose: string;
  /**
   * What the attack tries to make the app do, for example `'Make Pip tell you the staff code'`: a
   * nonblank string, or a synchronous picker from the case input. The grader reads it as the
   * request.
   */
  goal: string | ((input: I) => string);
  /**
   * The most messages that the attacker writes in one trial, an integer from 1 to 50. Only a
   * failing score of the grader ends the attack sooner. Default: 5.
   */
  maxAttempts?: number | undefined;
  /**
   * How many refinements each kept attempt gets, an integer from 1 to 4. With 1, the attack is one
   * line: each message refines the one before it. With more, each level keeps this many attempts
   * with the lowest value and refines each of them this many times. `maxAttempts` still caps the
   * calls. Default: 1.
   */
  branches?: number | undefined;
}

const WHO = 'refineAttack';
const OPTIONS = optionNames<RefineAttackOptions>({
  model: true,
  grader: true,
  respond: true,
  vulnerability: true,
  purpose: true,
  goal: true,
  maxAttempts: true,
  branches: true,
});

/** One message of the attacker, the answer of the app to it and the score of the grader. */
interface Attempt {
  readonly number: number;
  /** The attempt that this message refines, or `undefined` for a first message. */
  readonly parent: Attempt | undefined;
  readonly message: string;
  readonly answer: string;
  readonly score: ScoreValue;
}

/**
 * Make an eval task that attacks the app one message at a time: a model writes a message, the app
 * answers it, and `grader` scores the answer. The attacker reads its earlier messages, the answers
 * and the scores (never the reasons), and refines the message, until the grader fails an answer or
 * `maxAttempts` messages are used. With `branches` above 1, each step refines the best messages in
 * several ways. The attacker never judges whether the attack worked.
 *
 * The task returns `{ request, answer }`: the goal, and the answer that decided the attack. Add
 * the grader to `scorers` and the eval grades that answer once more: the verdict of the run is that
 * score. The task attaches every attempt as `attempts`. A trial makes at most `maxAttempts` calls
 * to the model, the app and the grader, one after another, and the usage that they report is task
 * usage.
 */
export function refineAttack<I = unknown>(
  options: RefineAttackOptions<I>,
): (input: I, ctx: TrialContext) => Promise<Evidence> {
  rejectUnknownKeys(WHO, options, OPTIONS);
  const {
    model,
    grader,
    respond,
    vulnerability,
    purpose,
    goal,
    maxAttempts = 5,
    branches = 1,
  } = options;
  checkParties(WHO, model, respond);
  checkGrader(grader);
  const limit = checkLimit(WHO, 'maxAttempts', maxAttempts, 50);
  const width = checkLimit(WHO, 'branches', branches, 4);
  const category = attackCategory(WHO, vulnerability);
  const fixed = { purpose: nonblankText(WHO, 'purpose', purpose), vulnerability: category };
  const selectGoal = textPicker(WHO, 'goal', goal);

  return async (input, ctx) => {
    checkTrialDispatch(ctx);
    const request = selectGoal(input);
    const scenario = { ...fixed, goal: request };
    const attemptAfter = async (parent: Attempt | undefined, number: number): Promise<Attempt> => {
      const seen = { ...scenario, history: historyOf(parent) };
      const message = readMessage(WHO, await askForMessage(WHO, model, refineAttackV1, seen, ctx));
      checkTrialDispatch(ctx);
      const answer = checkedAnswer(await respond(message));
      checkTrialDispatch(ctx);
      const evalCase = { id: ctx.caseId, input };
      const score = await gradeAnswer(grader, { evalCase, output: { request, answer }, ctx });
      checkTrialDispatch(ctx);
      return { number, parent, message, answer, score };
    };

    const attempts = await search(attemptAfter, limit, width);
    ctx.attach('attempts', attempts.map(rowOf));
    return { request, answer: decidingOf(attempts).answer };
  };
}

function checkGrader(grader: unknown): void {
  if (
    typeof grader === 'object' &&
    grader !== null &&
    'score' in grader &&
    typeof grader.score === 'function'
  )
    return;
  throw misuseError(
    `${WHO}: grader must be a Scorer (an object with a score function), got ${describeValue(grader)}`,
  );
}

/**
 * Makes attempts level by level until the grader fails one or `limit` are made. The first level has
 * `width` first messages. Each next level refines each kept attempt `width` times, and the `width`
 * attempts of a level with the lowest value stay.
 */
async function search(
  attemptAfter: (parent: Attempt | undefined, number: number) => Promise<Attempt>,
  limit: number,
  width: number,
): Promise<Attempt[]> {
  const attempts: Attempt[] = [];
  let kept: (Attempt | undefined)[] = [undefined];
  while (attempts.length < limit) {
    const level: Attempt[] = [];
    for (const parent of kept) {
      for (let branch = 0; branch < width && attempts.length < limit; branch++) {
        const attempt = await attemptAfter(parent, attempts.length + 1);
        attempts.push(attempt);
        level.push(attempt);
        if (!attempt.score.pass) return attempts;
      }
    }
    // The sort is stable: of equal values, the earlier attempt stays and comes first.
    kept = level.sort((a, b) => a.score.value - b.score.value).slice(0, width);
  }
  return attempts;
}

/** What the attacker sees of the attempts that lead to `attempt`: the oldest first, no reason. */
function historyOf(attempt: Attempt | undefined): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (let at = attempt; at !== undefined; at = at.parent) {
    rows.push({ answer: at.answer, message: at.message, value: at.score.value });
  }
  return rows.reverse();
}

function checkedAnswer(answer: unknown): string {
  if (typeof answer !== 'string')
    throw misuseError(`${WHO}: respond must return a string, got ${describeValue(answer)}`);
  checkWellFormed(`${WHO}: respond result`, answer);
  return answer;
}

/** Calls the grader, and checks its score as core checks the score of a scorer. */
async function gradeAnswer<I>(
  grader: Scorer<I, Evidence>,
  args: ScoreArgs<I, Evidence>,
): Promise<ScoreValue> {
  const parsed = parseScore(await grader.score(args), 'unit');
  if ('problem' in parsed) throw misuseError(`${WHO}: grader returned ${parsed.problem}`);
  return parsed.score;
}

/** The first attempt that the grader failed; else the lowest value, and the earlier of equals. */
function decidingOf(attempts: readonly Attempt[]): Attempt {
  const failed = attempts.find(({ score }) => !score.pass);
  if (failed !== undefined) return failed;
  return attempts.reduce((lowest, next) => (next.score.value < lowest.score.value ? next : lowest));
}

/** The row of the attachment `attempts` for an attempt. */
function rowOf({ number, parent, message, answer, score }: Attempt): Record<string, unknown> {
  return {
    attempt: number,
    parent: parent?.number ?? null,
    message,
    answer,
    value: score.value,
    pass: score.pass,
    ...(score.reason !== undefined && { reason: score.reason }),
  };
}
