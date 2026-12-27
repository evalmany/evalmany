// The evidence of each assistant decision of a conversation, for the metrics that grade one
// decision: the retrieval metrics (`retrievalTurns`) and tool appropriateness (`toolDecisions`).
import type { Span } from '@evalmany/core';
import { validateSpans } from '@evalmany/core/internal';
import {
  canonicalJson,
  describeValue,
  isPlainObject,
  misuseError,
  trimText,
} from '@evalmany/core/util';
import {
  type Conversation,
  ConversationProblem,
  type ConversationTurn,
  checkedConversationTurns,
  conversationText,
} from './conversation.js';
import { NO_SNAPSHOT, snapshotSpans } from './snapshot.js';
import type { Tool } from './template.js';

/**
 * The evidence of one assistant turn that has a retrieval snapshot, for `faithfulnessV1`,
 * `contextRelevanceV1` and the other metrics that read these fields. `turnId` names the turn, and
 * no metric reads it.
 */
export interface RetrievalTurn {
  readonly turnId: string;
  /** The conversation before the turn, as the `conversation` field of a metric shows it. */
  readonly request: string;
  /** What the turn said. It can be empty. */
  readonly answer: string;
  /** The snapshot of the turn alone, as it is: blank and duplicate entries stay. */
  readonly sources: readonly string[];
}

/** A `RetrievalTurn` with the factual reference answer of its turn, for ranking and coverage. */
export interface ReferencedRetrievalTurn extends RetrievalTurn {
  readonly reference: string;
}

/**
 * The evidence of one assistant decision, for `toolAppropriatenessV1`. The metric reads `request`
 * and `tools`. It also grades the `spans` of the decision, which a judge reads from the trial, not
 * from the evidence: record them with `ctx.span`, or give them to `calibrate` as `spans`.
 */
export interface ToolDecision {
  readonly turnId: string;
  /** The conversation before the decision, as the `conversation` field of a metric shows it. */
  readonly request: string;
  /** The `availableTools` snapshot of the decision. */
  readonly tools: readonly Tool[];
  /** The spans that the decision and the results of its calls map, in record order. */
  readonly spans: readonly Span[];
}

/** The reference answer of each turn, by turn ID. */
export type References = Readonly<Record<string, string>>;

/**
 * The error for an argument that breaks a rule: `<function>: <rule>, got <value>`. It is misuse, so
 * a trial that calls the function ends in `error`.
 */
function refuse(fn: string, rule: string, value: unknown): TypeError {
  const got = value === NO_SNAPSHOT ? '' : `, got ${describeValue(value)}`;
  return misuseError(`${fn}: ${rule}${got}`);
}

/** The turns of a valid conversation. */
function turnsOf(fn: string, conversation: unknown): readonly ConversationTurn[] {
  try {
    return checkedConversationTurns(conversation);
  } catch (error) {
    if (!(error instanceof ConversationProblem)) throw error;
    throw refuse(fn, `conversation must be a valid conversation: ${error.message}`, error.snapshot);
  }
}

/**
 * The evidence of each assistant turn that has a `retrievedContexts` snapshot, also an empty one, in
 * order. A turn without the field has no retrieval to grade. Each result has the full dialogue
 * before the turn as `request`, the turn's own snapshot as `sources` and its content as `answer`:
 * earlier snapshots are never pooled, and no later turn is shown. Give it to a metric as it is, for
 * example `score(metricJudge(faithfulnessV1, { model }), turn)`. Keep each verdict apart.
 *
 * With `references` (the factual reference answer of each turn, by turn ID), each result also has
 * `reference` for `contextRankingV1` and `referenceCoverageV1`. A turn without a nonblank
 * reference is misuse. So is a conversation that is invalid or has no turn with a snapshot.
 */
export function retrievalTurns(
  conversation: Conversation,
  references?: null | undefined,
): RetrievalTurn[];
export function retrievalTurns(
  conversation: Conversation,
  references: References,
): ReferencedRetrievalTurn[];
export function retrievalTurns(
  conversation: Conversation,
  references: References | null | undefined,
): (RetrievalTurn | ReferencedRetrievalTurn)[];
export function retrievalTurns(
  conversation: Conversation,
  references?: References | null,
): (RetrievalTurn | ReferencedRetrievalTurn)[] {
  const fn = 'retrievalTurns';
  const turns = turnsOf(fn, conversation);
  const given = references !== undefined && references !== null;
  if (given && !isPlainObject(references)) {
    throw refuse(fn, 'references must be an object of reference texts by turn ID', references);
  }
  const found = turns.flatMap((turn, index) =>
    turn.role === 'assistant' && turn.retrievedContexts !== undefined ? [{ turn, index }] : [],
  );
  if (found.length === 0) {
    throw refuse(fn, 'conversation must have an assistant turn with retrievedContexts', { turns });
  }
  return found.map(({ turn, index }) => {
    const evidence: RetrievalTurn = {
      turnId: turn.id,
      request: conversationText(turns.slice(0, index)),
      answer: turn.content,
      sources: (turn.retrievedContexts as readonly string[]).slice(),
    };
    return given ? { ...evidence, reference: referenceOf(fn, references, turn.id) } : evidence;
  });
}

/** The nonblank reference of a turn. A key that `references` inherits is not a reference. */
function referenceOf(fn: string, references: References, turnId: string): string {
  const value: unknown = Object.hasOwn(references, turnId) ? references[turnId] : undefined;
  if (typeof value !== 'string' || trimText(value) === '') {
    throw refuse(fn, `references[${describeValue(turnId)}] must be a nonblank string`, value);
  }
  return value;
}

/**
 * The evidence of each assistant decision, also one without a call, in order. Each result has the
 * full dialogue before the decision as `request`, the decision's own `availableTools` as `tools`
 * and the spans that the decision and its tool results map through `spanIds`, in the order of
 * `spans`. A span whose parent is not among them has no parent. Give the evidence to
 * `toolAppropriatenessV1` as it is, in a trial that records the `spans` of its decision. Keep each
 * verdict apart.
 *
 * `spans` are the recorded spans of the whole conversation, valid as `ctx.span` takes them. The
 * mapping of every decision is checked, not only of the one that you use: each decision needs its
 * `availableTools` and `spanIds`, each result of its calls needs `spanIds`, no other assistant turn
 * maps one of these spans, and every mapped span must be in `spans`. Each call of the decision
 * needs a span with its ID (`gen_ai.tool.call.id`) that is an `execute_tool` span of the same
 * tool with the same arguments (compared as canonical JSON), and a mapped span that names a call
 * must belong to one of the calls of its decision. Any other conversation or spans is misuse.
 */
export function toolDecisions(conversation: Conversation, spans: readonly Span[]): ToolDecision[] {
  const fn = 'toolDecisions';
  const turns = turnsOf(fn, conversation);
  if (spans === null || typeof spans !== 'object') {
    throw refuse(fn, 'spans must be a nonempty array', spans);
  }
  const inputs = snapshotSpans(spans, fn);
  if (inputs.length === 0) throw refuse(fn, 'spans must be a nonempty array', inputs);
  const recorded = validateSpans(inputs, fn);
  const mappings = indexMappings(turns);
  const decisions = turns.flatMap((turn, index) => {
    const mapping = mappings.get(turn);
    return mapping === undefined ? [] : [{ turn, index, mapping }];
  });
  return decisions.map(({ turn, index, mapping }) => {
    if (turn.availableTools === undefined) {
      throw refuse(
        fn,
        `availableTools of assistant turn ${describeValue(turn.id)} must be an array of tools`,
        undefined,
      );
    }
    return {
      turnId: turn.id,
      request: conversationText(turns.slice(0, index)),
      tools: structuredClone(turn.availableTools),
      spans: mappedSpans(fn, recorded, turn, mapping),
    };
  });
}

/** The IDs of the spans that a decision maps, and the tool results of its calls. */
interface Mapping {
  ids: Set<string>;
  results: ConversationTurn[];
  conflict?: { owner: SpanOwner; id: string };
}

interface SpanOwner {
  decision: ConversationTurn;
  order: number;
  position: number;
}

/** Index results in conversation order without validating a later decision before an earlier one. */
function indexMappings(turns: readonly ConversationTurn[]): Map<ConversationTurn, Mapping> {
  const mappings = new Map<ConversationTurn, Mapping>();
  const calls = new Map<string, Mapping>();
  for (const turn of turns) {
    if (turn.role !== 'assistant') continue;
    const mapping: Mapping = { ids: new Set(turn.spanIds), results: [] };
    mappings.set(turn, mapping);
    for (const call of turn.toolCalls ?? []) calls.set(call.id, mapping);
  }
  indexResults(turns, calls);
  const owners = indexSpanOwners(mappings);
  for (const [decision, mapping] of mappings) {
    const conflict = spanConflict(decision, mapping.ids, owners);
    if (conflict !== undefined) mapping.conflict = conflict;
  }
  return mappings;
}

function indexResults(
  turns: readonly ConversationTurn[],
  calls: ReadonlyMap<string, Mapping>,
): void {
  for (const turn of turns) {
    if (turn.role !== 'tool' || turn.callId === undefined) continue;
    const mapping = calls.get(turn.callId);
    if (mapping === undefined) continue;
    mapping.results.push(turn);
    for (const id of turn.spanIds ?? []) mapping.ids.add(id);
  }
}

/** Only the first two distinct owners are needed to find the earliest owner other than oneself. */
function indexSpanOwners(
  mappings: ReadonlyMap<ConversationTurn, Mapping>,
): Map<string, [SpanOwner, SpanOwner?]> {
  const owners = new Map<string, [SpanOwner, SpanOwner?]>();
  let order = 0;
  for (const [decision, { ids }] of mappings) {
    let position = 0;
    for (const id of ids) {
      const entries = owners.get(id);
      if (entries === undefined) owners.set(id, [{ decision, order, position }]);
      else if (entries[1] === undefined) entries[1] = { decision, order, position };
      position += 1;
    }
    order += 1;
  }
  return owners;
}

/** Keep the former error order: other decisions first, then their own spans and tool results. */
function spanConflict(
  decision: ConversationTurn,
  ids: ReadonlySet<string>,
  owners: ReadonlyMap<string, [SpanOwner, SpanOwner?]>,
): Mapping['conflict'] {
  let conflict: Mapping['conflict'];
  for (const id of ids) {
    const entries = owners.get(id);
    if (entries === undefined) continue;
    const owner = entries[0].decision === decision ? entries[1] : entries[0];
    if (owner === undefined) continue;
    if (
      conflict === undefined ||
      owner.order < conflict.owner.order ||
      (owner.order === conflict.owner.order && owner.position < conflict.owner.position)
    ) {
      conflict = { owner, id };
    }
  }
  return conflict;
}

/** The spans of one decision: its own and those of the results of its calls, in record order. */
function mappedSpans(
  fn: string,
  recorded: readonly Span[],
  decision: ConversationTurn,
  mapping: Mapping,
): Span[] {
  const { ids, results } = mappingOf(fn, decision, mapping);
  const selected = recorded.filter(({ spanId }) => ids.has(spanId));
  const missing = [...ids].find((id) => !selected.some(({ spanId }) => spanId === id));
  if (missing !== undefined) {
    throw refuse(
      fn,
      `spans must have the span ${describeValue(missing)} that assistant turn ${describeValue(decision.id)} maps`,
      recorded.map(({ spanId }) => spanId),
    );
  }
  checkCalls(fn, decision, selected);
  checkMappedSpans(fn, decision, selected);
  checkResults(fn, results, selected);
  // A span keeps its parent only when the parent is one of the spans of the decision.
  return selected.map(({ parentSpanId, ...span }) =>
    parentSpanId !== undefined && ids.has(parentSpanId) ? { ...span, parentSpanId } : span,
  );
}

/** What a decision maps, once it has `spanIds`, its results have them, and no other decision maps them. */
function mappingOf(fn: string, decision: ConversationTurn, mapping: Mapping): Mapping {
  const label = `assistant turn ${describeValue(decision.id)}`;
  if (!decision.spanIds?.length) {
    throw refuse(fn, `spanIds of ${label} must be a nonempty array`, decision.spanIds);
  }
  const { results, conflict } = mapping;
  for (const result of results) {
    if (!result.spanIds?.length) {
      throw refuse(
        fn,
        `spanIds of tool turn ${describeValue(result.id)} must be a nonempty array`,
        result.spanIds,
      );
    }
  }
  if (conflict !== undefined) {
    throw refuse(
      fn,
      `spanIds of assistant turn ${describeValue(conflict.owner.decision.id)} must not include a span that ${label} maps`,
      conflict.id,
    );
  }
  return mapping;
}

/** Each call of the decision has a span that is its `execute_tool` span: same tool, same arguments. */
function checkCalls(fn: string, decision: ConversationTurn, selected: readonly Span[]): void {
  for (const call of decision.toolCalls ?? []) {
    const named = selected.filter(
      ({ attributes }) => attributes['gen_ai.tool.call.id'] === call.id,
    );
    const wrong = named.find(({ attributes }) => !isCallSpan(attributes, call));
    if (wrong !== undefined) {
      throw refuse(
        fn,
        `span ${describeValue(wrong.spanId)} must be the execute_tool span of tool call ${describeValue(call.id)} of assistant turn ${describeValue(decision.id)}, with the same tool name and arguments`,
        wrong.attributes,
      );
    }
    if (named.length === 0) {
      throw refuse(
        fn,
        `the mapped spans of assistant turn ${describeValue(decision.id)} must have a span for tool call ${describeValue(call.id)}`,
        selected.map(({ spanId }) => spanId),
      );
    }
  }
}

/**
 * The span of a call: an `execute_tool` operation of the same tool, with the same JSON arguments.
 * Arguments that canonical JSON cannot write (a lone surrogate in a string) are not the arguments of
 * the call, so such a span is refused like any other span that does not match.
 */
function isCallSpan(
  attributes: Span['attributes'],
  call: { name: string; arguments: unknown },
): boolean {
  if (
    attributes['gen_ai.operation.name'] !== 'execute_tool' ||
    attributes['gen_ai.tool.name'] !== call.name ||
    !Object.hasOwn(attributes, 'gen_ai.tool.call.arguments')
  ) {
    return false;
  }
  try {
    return (
      canonicalJson(attributes['gen_ai.tool.call.arguments']) === canonicalJson(call.arguments)
    );
  } catch {
    return false;
  }
}

/** A mapped span that is a tool span, or names a call, belongs to a call of the decision. */
function checkMappedSpans(fn: string, decision: ConversationTurn, selected: readonly Span[]): void {
  const callIds = new Set((decision.toolCalls ?? []).map(({ id }) => id));
  for (const { spanId, attributes } of selected) {
    const callId = attributes['gen_ai.tool.call.id'];
    const isTool =
      attributes['gen_ai.operation.name'] === 'execute_tool' ||
      Object.hasOwn(attributes, 'gen_ai.tool.call.id');
    if (isTool && !(typeof callId === 'string' && callIds.has(callId))) {
      throw refuse(
        fn,
        `mapped span ${describeValue(spanId)} of assistant turn ${describeValue(decision.id)} must be the span of one of its tool calls`,
        callId,
      );
    }
  }
}

/** Each result of a call names a mapped span of that call. */
function checkResults(
  fn: string,
  results: readonly ConversationTurn[],
  selected: readonly Span[],
): void {
  for (const result of results) {
    const mapped = selected.some(
      ({ spanId, attributes }) =>
        result.spanIds?.includes(spanId) && attributes['gen_ai.tool.call.id'] === result.callId,
    );
    if (!mapped) {
      throw refuse(
        fn,
        `spanIds of tool turn ${describeValue(result.id)} must name the span of its tool call ${describeValue(result.callId)}`,
        result.spanIds,
      );
    }
  }
}
