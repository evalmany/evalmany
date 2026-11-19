import type { TrialContext } from '@trialkit/core';
import type OpenAI from 'openai';
import type {
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';
import { executeTool, toolArguments, tools } from './tools.ts';

export const AGENT_MODEL = 'openai/gpt-4.1-mini';
export const JUDGE_MODEL = 'anthropic/claude-haiku-5.5';

const definitions: ChatCompletionTool[] = tools.map(({ name, description, inputSchema }) => ({
  type: 'function',
  function: { name, description, parameters: inputSchema },
}));

/** Run the app's OpenAI client and record the finished model and tool operations. */
export async function supportAgent(
  client: OpenAI,
  question: string,
  ctx: TrialContext,
): Promise<string> {
  const messages: ChatCompletionMessageParam[] = [
    {
      role: 'system',
      content: 'You are a support agent. Use the tools to investigate and resolve the request.',
    },
    { role: 'user', content: question },
  ];
  // A broken model cannot run forever. The eval has a stricter tool-call policy.
  for (let turn = 0; turn < 8; turn++) {
    const reply = await client.chat.completions.create(
      { model: AGENT_MODEL, messages, tools: definitions },
      { signal: ctx.signal },
    );
    if (reply.usage != null) {
      ctx.addUsage({
        inputTokens: reply.usage.prompt_tokens,
        outputTokens: reply.usage.completion_tokens,
      });
    }
    const message = reply.choices[0]?.message;
    if (message === undefined) throw new Error('The model gave no assistant message.');
    ctx.span({
      name: 'chat',
      spanId: `chat-${turn}`,
      status: 'ok',
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.request.model': AGENT_MODEL,
        'gen_ai.output.messages': [{ role: 'assistant', content: message.content ?? '' }],
      },
    });
    const calls = message.tool_calls ?? [];
    if (calls.length === 0) {
      if (typeof message.content !== 'string') throw new Error('The model gave no final answer.');
      return message.content;
    }
    messages.push({ role: 'assistant', content: message.content, tool_calls: calls });
    runTools(calls, messages, ctx, turn);
  }
  throw new Error('The agent exceeded its model-turn limit.');
}

function runTools(
  calls: ChatCompletionMessageToolCall[],
  messages: ChatCompletionMessageParam[],
  ctx: TrialContext,
  turn: number,
): void {
  for (const [index, call] of calls.entries()) {
    if (call.type !== 'function') throw new Error('The model requested a non-function tool.');
    const args = toolArguments(JSON.parse(call.function.arguments) as unknown);
    const result = executeTool(call.function.name, args);
    ctx.span({
      name: `execute_tool ${call.function.name}`,
      spanId: `tool-${turn}-${index}`,
      parentSpanId: `chat-${turn}`,
      status: 'ok',
      attributes: {
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': call.function.name,
        'gen_ai.tool.call.id': call.id,
        'gen_ai.tool.call.arguments': args,
        'gen_ai.tool.call.result': result,
      },
    });
    messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
  }
}
