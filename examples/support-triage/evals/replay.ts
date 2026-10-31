// Replays recorded model replies, so the eval runs end to end in CI with no model calls and no fees.
// `scripts/record.ts` writes `recordings.json` from the JSON Lines files of a real run.
import type { ModelTarget } from '../src/model.ts';
import type { TokenUsage, Triage } from '../src/triage.ts';
import { fakeOpenAI } from '../test/fake-openai.ts';
import recordings from './recordings.json' with { type: 'json' };
import { tickets } from './triage.eval.ts';

export interface RecordedReply {
  triage: Triage;
  usage?: TokenUsage;
}

export interface Recordings {
  /** The prompt label of the recorded run. Replies to an older prompt still replay; the label shows it. */
  prompt: string;
  /** Model spec → case id → one reply per attempt. */
  models: Record<string, Record<string, RecordedReply[]>>;
}

const recorded = recordings as Recordings;
const caseIdByTicket = new Map(tickets.cases.map((c) => [c.input, c.id]));

/** `replay:<model spec>`, for example `replay:openrouter:z-ai/glm-5.3-flash`. */
export function replayModel(spec: string): ModelTarget & { recordedPrompt: string } {
  const model = spec.slice('replay:'.length);
  const replies = recorded.models[model];
  if (!replies) {
    throw new Error(
      `${spec}: no recording; recorded models: ${Object.keys(recorded.models).join(', ')}`,
    );
  }
  const calls = new Map<string, number>();
  const client = fakeOpenAI((body) => {
    const ticket = body.messages.find((m) => m.role === 'user')?.content ?? '';
    const caseId = caseIdByTicket.get(ticket);
    const forCase = caseId === undefined ? undefined : replies[caseId];
    if (!caseId || !forCase?.length) {
      return { status: 404, content: `no recorded reply for this ticket; run scripts/record.ts` };
    }
    const call = calls.get(caseId) ?? 0;
    calls.set(caseId, call + 1);
    const reply = forCase[call % forCase.length] as RecordedReply;
    return { content: JSON.stringify(reply.triage), ...(reply.usage && { usage: reply.usage }) };
  });
  return { id: spec, model, client, recordedPrompt: recorded.prompt };
}
