import type { ModelClient } from '@trialkit/core';
import type { Conversation } from '@trialkit/judge';

export declare const model: ModelClient;
export declare const gradeModel: ModelClient;
export declare const persona: string;
export declare function app(chat: Conversation): Promise<string>;
