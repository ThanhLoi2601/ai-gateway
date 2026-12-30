import { z } from 'zod';
import { isRecord } from './types.js';

export const textPartSchema = z.object({
  type: z.literal('text'),
  text: z.string(),
});

export type TextContentPart = z.infer<typeof textPartSchema>;

export const messageContentSchema = z.union([z.string(), z.array(textPartSchema)]);
export type MessageContent = z.infer<typeof messageContentSchema>;

export const assistantToolCallSchema = z.object({
  id: z.string().trim().min(1, 'tool_call id must be a non-empty string'),
  type: z.literal('function').optional().default('function'),
  function: z.object({
    name: z.string().trim().min(1, 'tool_call function.name must be a non-empty string'),
    arguments: z.string(),
  }),
});

export type AssistantToolCall = z.infer<typeof assistantToolCallSchema>;

export const systemMessageSchema = z.object({
  role: z.literal('system'),
  content: messageContentSchema,
  name: z.string().optional(),
});

export const developerMessageSchema = z.object({
  role: z.literal('developer'),
  content: messageContentSchema,
  name: z.string().optional(),
});

export const userMessageSchema = z.object({
  role: z.literal('user'),
  content: messageContentSchema,
  name: z.string().optional(),
});

export const assistantMessageSchema = z.object({
  role: z.literal('assistant'),
  content: messageContentSchema.nullable().optional(),
  tool_calls: z.array(assistantToolCallSchema).optional(),
  name: z.string().optional(),
});

export const toolMessageSchema = z.object({
  role: z.literal('tool'),
  tool_call_id: z.string().trim().min(1, 'tool_call_id must be a non-empty string'),
  content: messageContentSchema,
  name: z.string().optional(),
});

export const chatMessageSchema = z.discriminatedUnion('role', [
  systemMessageSchema,
  developerMessageSchema,
  userMessageSchema,
  assistantMessageSchema,
  toolMessageSchema,
]);

export type ChatMessage = z.infer<typeof chatMessageSchema>;

export const toolFunctionSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'tool function.name must be a non-empty string')
    .max(128, 'tool function.name must be at most 128 characters'),
  description: z.string().optional(),
  parameters: z.record(z.unknown()).optional(),
  strict: z.boolean().optional(),
});

export const toolDefinitionSchema = z.object({
  type: z.literal('function'),
  function: toolFunctionSchema,
});

export type ToolDefinition = z.infer<typeof toolDefinitionSchema>;

export const toolChoiceFunctionSchema = z.object({
  type: z.literal('function'),
  function: z.object({
    name: z.string().trim().min(1, 'tool_choice function.name must be a non-empty string'),
  }),
});

export const toolChoiceSchema = z.union([
  z.enum(['auto', 'none', 'required']),
  toolChoiceFunctionSchema,
]);

export type ToolChoice = z.infer<typeof toolChoiceSchema>;

export const chatCompletionRequestSchema = z.object({
  model: z.string().trim().min(1, 'model must be a non-empty string'),
  messages: z.array(chatMessageSchema).min(1, 'messages must contain at least one message'),
  stream: z.boolean().optional().default(false),
  stream_options: z
    .object({
      include_usage: z.boolean().optional(),
    })
    .optional(),
  tools: z.array(toolDefinitionSchema).optional(),
  tool_choice: toolChoiceSchema.optional(),
  parallel_tool_calls: z.boolean().optional(),
});

export type ChatCompletionRequest = z.infer<typeof chatCompletionRequestSchema>;

export interface NonTextPartInfo {
  messageIndex: number;
  partIndex: number;
  partType: string;
}

export function findNonTextContentPart(messages: unknown): NonTextPartInfo | null {
  if (!Array.isArray(messages)) {
    return null;
  }
  for (let msgIdx = 0; msgIdx < messages.length; msgIdx += 1) {
    const msg = messages[msgIdx];
    if (!isRecord(msg) || !Array.isArray(msg.content)) {
      continue;
    }
    for (let partIdx = 0; partIdx < msg.content.length; partIdx += 1) {
      const part = msg.content[partIdx];
      if (isRecord(part) && part.type !== 'text') {
        return {
          messageIndex: msgIdx,
          partIndex: partIdx,
          partType: typeof part.type === 'string' ? part.type : String(part.type),
        };
      }
    }
  }
  return null;
}

export function extractTextContent(content: MessageContent | null | undefined): string {
  if (content === null || content === undefined) {
    return '';
  }
  if (typeof content === 'string') {
    return content;
  }
  return content.map((part) => part.text).join('');
}
