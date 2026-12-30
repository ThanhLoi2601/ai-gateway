export type CanonicalRole = 'system' | 'user' | 'assistant' | 'tool';

export interface CanonicalCacheControl {
  type: 'ephemeral';
}

export type CanonicalContentBlock =
  | { type: 'text'; text: string; cacheControl?: CanonicalCacheControl }
  | { type: 'thinking'; thinking: string; signature?: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | {
      type: 'tool_result';
      toolUseId: string;
      toolName?: string;
      content: string;
      isError?: boolean;
    }
  | { type: 'image_url'; url: string; detail?: 'auto' | 'low' | 'high' };

export interface CanonicalMessage {
  role: CanonicalRole;
  content: CanonicalContentBlock[];
}

export interface CanonicalToolDefinition {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  strict?: boolean;
}

export type CanonicalToolChoice = 'auto' | 'none' | 'required' | { type: 'tool'; name: string };

export type CanonicalResponseFormat =
  | { type: 'text' | 'json_object' }
  | { type: 'json_schema'; jsonSchema: Record<string, unknown> };

export type CanonicalReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high';

export interface CanonicalRequestMetadata {
  vendorExtensions?: Record<string, unknown>;
}

export interface CanonicalRequest {
  requestId: string;
  model: string;
  messages: CanonicalMessage[];
  tools?: CanonicalToolDefinition[];
  toolChoice?: CanonicalToolChoice;
  stream: boolean;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  stopSequences?: string[];
  responseFormat?: CanonicalResponseFormat;
  reasoningEffort?: CanonicalReasoningEffort;
  metadata?: CanonicalRequestMetadata;
}

export interface CanonicalUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

export type CanonicalFinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'error';

export type CanonicalStreamEvent =
  | { type: 'message_start'; id: string; model: string }
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string; signature?: string }
  | { type: 'tool_call_start'; index: number; id: string; name: string }
  | { type: 'tool_call_delta'; index: number; argumentsDelta: string }
  | { type: 'tool_call_end'; index: number }
  | { type: 'usage'; usage: CanonicalUsage }
  | { type: 'done'; finishReason: CanonicalFinishReason }
  | { type: 'error'; code: string; message: string };

export interface CanonicalResponse {
  id: string;
  model: string;
  content: CanonicalContentBlock[];
  finishReason: CanonicalFinishReason;
  usage: CanonicalUsage;
  createdAt?: number;
}
