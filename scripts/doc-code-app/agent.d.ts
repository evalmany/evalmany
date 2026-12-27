import type { Conversation } from '@evalmany/judge';

export declare function converse(input: {
  conversation: Conversation;
}): Promise<{ conversation: Conversation }>;
