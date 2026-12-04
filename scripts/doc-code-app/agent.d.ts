import type { Conversation } from '@trialkit/judge';

export declare function converse(input: {
  conversation: Conversation;
}): Promise<{ conversation: Conversation }>;
