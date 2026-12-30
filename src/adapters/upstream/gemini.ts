import { randomBytes } from 'node:crypto';
import type { ProviderConfig, ProviderType } from '../../config/schema.js';
import type {
  CanonicalContentBlock,
  CanonicalFinishReason,
  CanonicalRequest,
  CanonicalResponse,
  CanonicalStreamEvent,
  CanonicalUsage,
} from '../../core/canonical.js';
import { GatewayError, mapUpstreamHttpError, parseRetryAfterMs } from '../../core/errors.js';
import {
  MAX_ERROR_BODY_BYTES,
  createAttemptAbortState,
  isRecord,
  mergeHeaders,
  normalizeTransportError,
  readTextCapped,
  resolveProviderConnectTimeoutMs,
} from './http-utils.js';
import { parseSseStream } from './sse-parser.js';
import type { UpstreamAdapter, UpstreamAdapterContext } from './types.js';

const DATA_URL_REGEX = /^data:([^;,]+);base64,(.+)$/;

const STRIPPED_SCHEMA_KEYS: ReadonlySet<string> = new Set([
  '$schema',
  '$id',
  '$defs',
  'definitions',
  '$ref',
  '$comment',
  'additionalProperties',
  'default',
  'examples',
  'title',
]);

interface GeminiContentPayload {
  role: 'user' | 'model';
  parts: Array<Record<string, unknown>>;
}

function generateGeminiToolCallId(): string {
  return `call_gemini_${randomBytes(12).toString('base64url')}`;
}

function mapFinishReason(raw: unknown, hasToolCalls: boolean): CanonicalFinishReason {
  if (hasToolCalls) {
    return 'tool_calls';
  }
  if (typeof raw !== 'string') {
    return 'stop';
  }
  switch (raw) {
    case 'STOP':
      return 'stop';
    case 'MAX_TOKENS':
      return 'length';
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
      return 'content_filter';
    case 'MALFORMED_FUNCTION_CALL':
      return 'error';
    default:
      return 'stop';
  }
}

function hasPromptBlockReason(payload: Record<string, unknown>): boolean {
  return (
    isRecord(payload.promptFeedback) &&
    typeof payload.promptFeedback.blockReason === 'string' &&
    payload.promptFeedback.blockReason.length > 0
  );
}

function parseUsageMetadata(raw: unknown): CanonicalUsage | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }

  const hasAnyTokenField =
    typeof raw.promptTokenCount === 'number' ||
    typeof raw.candidatesTokenCount === 'number' ||
    typeof raw.cachedContentTokenCount === 'number' ||
    typeof raw.thoughtsTokenCount === 'number';
  if (!hasAnyTokenField) {
    return undefined;
  }

  const inputTokens = typeof raw.promptTokenCount === 'number' ? raw.promptTokenCount : 0;
  const outputTokens = typeof raw.candidatesTokenCount === 'number' ? raw.candidatesTokenCount : 0;
  const usage: CanonicalUsage = {
    inputTokens,
    outputTokens,
  };

  if (typeof raw.cachedContentTokenCount === 'number') {
    usage.cacheReadTokens = raw.cachedContentTokenCount;
  }
  if (typeof raw.thoughtsTokenCount === 'number') {
    usage.reasoningTokens = raw.thoughtsTokenCount;
  }

  return usage;
}

function collectDefs(root: Record<string, unknown>): Map<string, Record<string, unknown>> {
  const defs = new Map<string, Record<string, unknown>>();
  for (const containerKey of ['$defs', 'definitions'] as const) {
    const container = root[containerKey];
    if (!isRecord(container)) {
      continue;
    }
    for (const [name, value] of Object.entries(container)) {
      if (isRecord(value)) {
        defs.set(`#/${containerKey}/${name}`, value);
      }
    }
  }
  return defs;
}

function sanitizeSchemaNode(
  node: Record<string, unknown>,
  defs: ReadonlyMap<string, Record<string, unknown>>,
  seenRefs: ReadonlySet<string>,
): Record<string, unknown> {
  let working: Record<string, unknown> = node;

  const ref = typeof node.$ref === 'string' ? node.$ref : undefined;
  if (ref && defs.has(ref) && !seenRefs.has(ref)) {
    const target = defs.get(ref);
    if (target) {
      const nextSeen = new Set(seenRefs);
      nextSeen.add(ref);
      const merged: Record<string, unknown> = { ...target };
      for (const [key, value] of Object.entries(node)) {
        if (key !== '$ref') {
          merged[key] = value;
        }
      }
      working = sanitizeSchemaNode(merged, defs, nextSeen);
      return working;
    }
  }

  const out: Record<string, unknown> = {};
  let nullable = working.nullable === true;
  let pendingRequired: string[] | undefined;
  let cyclicFallbackType: string | undefined;

  if (ref && defs.has(ref) && seenRefs.has(ref)) {
    const target = defs.get(ref);
    if (target && typeof target.type === 'string' && target.type !== 'null') {
      cyclicFallbackType = target.type;
    }
  }

  for (const [key, value] of Object.entries(working)) {
    if (STRIPPED_SCHEMA_KEYS.has(key)) {
      continue;
    }

    if (key === 'type') {
      if (Array.isArray(value)) {
        const types = value.filter((item): item is string => typeof item === 'string');
        if (types.includes('null')) {
          nullable = true;
        }
        const nonNullTypes = types.filter((item) => item !== 'null');
        if (nonNullTypes.length > 0 && nonNullTypes[0] !== undefined) {
          out.type = nonNullTypes[0];
        }
      } else if (typeof value === 'string') {
        if (value === 'null') {
          nullable = true;
        } else {
          out.type = value;
        }
      }
      continue;
    }

    if (key === 'anyOf' || key === 'oneOf') {
      if (Array.isArray(value)) {
        const branches = value.filter((item): item is Record<string, unknown> => isRecord(item));
        const nullBranchCount = branches.filter((branch) => branch.type === 'null').length;
        const nonNullBranches = branches.filter((branch) => branch.type !== 'null');

        if (nullBranchCount > 0) {
          nullable = true;
        }

        if (nonNullBranches.length === 1 && nonNullBranches[0]) {
          const unwrapped = sanitizeSchemaNode(nonNullBranches[0], defs, seenRefs);
          for (const [uKey, uValue] of Object.entries(unwrapped)) {
            if (!(uKey in out)) {
              out[uKey] = uValue;
            }
          }
        } else if (nonNullBranches.length > 0) {
          const sanitizedBranches = nonNullBranches.map((branch) =>
            sanitizeSchemaNode(branch, defs, seenRefs),
          );
          out.anyOf = sanitizedBranches;
        }
      }
      continue;
    }

    if (key === 'properties') {
      if (isRecord(value)) {
        const sanitizedProps: Record<string, unknown> = {};
        for (const [propName, propSchema] of Object.entries(value)) {
          if (isRecord(propSchema)) {
            sanitizedProps[propName] = sanitizeSchemaNode(propSchema, defs, seenRefs);
          }
        }
        if (Object.keys(sanitizedProps).length > 0) {
          out.properties = sanitizedProps;
        }
      }
      continue;
    }

    if (key === 'items') {
      if (isRecord(value)) {
        out.items = sanitizeSchemaNode(value, defs, seenRefs);
      } else if (Array.isArray(value)) {
        const tupleSchemas = value.filter((item): item is Record<string, unknown> =>
          isRecord(item),
        );
        if (tupleSchemas.length === 1 && tupleSchemas[0]) {
          out.items = sanitizeSchemaNode(tupleSchemas[0], defs, seenRefs);
        } else if (tupleSchemas.length > 1) {
          out.items = sanitizeSchemaNode({ anyOf: tupleSchemas }, defs, seenRefs);
        }
      }
      continue;
    }

    if (key === 'required') {
      if (Array.isArray(value)) {
        pendingRequired = value.filter((item): item is string => typeof item === 'string');
      }
      continue;
    }

    if (key === 'nullable') {
      if (value === true) {
        nullable = true;
      }
      continue;
    }

    out[key] = value;
  }

  if (out.type === undefined && cyclicFallbackType !== undefined) {
    out.type = cyclicFallbackType;
  }

  if (pendingRequired !== undefined) {
    const props = isRecord(out.properties) ? out.properties : undefined;
    if (props) {
      const filtered = pendingRequired.filter((name) => Object.hasOwn(props, name));
      if (filtered.length > 0) {
        out.required = filtered;
      }
    } else if (out.type !== 'object') {
      if (pendingRequired.length > 0) {
        out.required = pendingRequired;
      }
    }
  }

  if (nullable) {
    out.nullable = true;
  }

  return out;
}

export function sanitizeGeminiSchema(
  schema: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const defs = collectDefs(schema);
  const sanitized = sanitizeSchemaNode(schema, defs, new Set());

  const isObjectRoot =
    sanitized.type === 'object' || (sanitized.type === undefined && !('anyOf' in sanitized));
  if (isObjectRoot) {
    const props = sanitized.properties;
    if (!isRecord(props) || Object.keys(props).length === 0) {
      return undefined;
    }
  }

  return sanitized;
}

export function buildGeminiUrl(baseUrl: string, model: string, stream: boolean): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  const versionedBase =
    trimmed.endsWith('/v1beta') || trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1beta`;
  const normalizedModel = model.startsWith('models/') ? model.slice('models/'.length) : model;
  const encodedModel = encodeURIComponent(normalizedModel);
  const action = stream ? ':streamGenerateContent?alt=sse' : ':generateContent';
  return `${versionedBase}/models/${encodedModel}${action}`;
}

export function buildGeminiHeaders(
  providerConfig: ProviderConfig,
  apiKey: string,
  stream: boolean,
): Headers {
  return mergeHeaders(providerConfig.defaultHeaders, {
    'content-type': 'application/json',
    'x-goog-api-key': apiKey,
    accept: stream ? 'text/event-stream' : 'application/json',
  });
}

function pushMergedContent(
  contents: GeminiContentPayload[],
  role: 'user' | 'model',
  parts: Array<Record<string, unknown>>,
): void {
  if (parts.length === 0) {
    return;
  }
  const previous = contents[contents.length - 1];
  if (previous && previous.role === role) {
    previous.parts.push(...parts);
    return;
  }
  contents.push({ role, parts });
}

function buildFunctionResponsePart(
  block: Extract<CanonicalContentBlock, { type: 'tool_result' }>,
  toolNameByCallId: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const resolvedName =
    toolNameByCallId.get(block.toolUseId) ?? (block.toolName?.trim() || undefined);
  if (!resolvedName) {
    throw new GatewayError({
      message: `Cannot resolve function name for tool_call_id "${block.toolUseId}"`,
      status: 400,
      type: 'invalid_request_error',
      code: 'invalid_request_error',
      param: 'messages',
      failureKind: 'client_error',
    });
  }

  const responsePayload: Record<string, unknown> = { content: block.content };
  if (block.isError !== undefined) {
    responsePayload.isError = block.isError;
  }

  return {
    functionResponse: {
      name: resolvedName,
      response: responsePayload,
    },
  };
}

function buildImagePart(
  block: Extract<CanonicalContentBlock, { type: 'image_url' }>,
): Record<string, unknown> {
  const match = DATA_URL_REGEX.exec(block.url);
  if (match?.[1] && match[2]) {
    return {
      inlineData: {
        mimeType: match[1],
        data: match[2],
      },
    };
  }
  return {
    fileData: {
      fileUri: block.url,
    },
  };
}

export function buildGeminiRequestBody(request: CanonicalRequest): Record<string, unknown> {
  const systemParts: Array<Record<string, unknown>> = [];
  const contents: GeminiContentPayload[] = [];
  const toolNameByCallId = new Map<string, string>();

  for (const message of request.messages) {
    if (message.role === 'system') {
      for (const block of message.content) {
        if (block.type === 'text' && block.text.length > 0) {
          systemParts.push({ text: block.text });
        }
      }
      continue;
    }

    if (message.role === 'assistant') {
      const parts: Array<Record<string, unknown>> = [];
      for (const block of message.content) {
        if (block.type === 'text' && block.text.length > 0) {
          parts.push({ text: block.text });
        } else if (block.type === 'tool_use') {
          toolNameByCallId.set(block.id, block.name);
          parts.push({
            functionCall: {
              name: block.name,
              args: block.input,
            },
          });
        }
      }
      pushMergedContent(contents, 'model', parts);
      continue;
    }

    if (message.role === 'tool') {
      const parts: Array<Record<string, unknown>> = [];
      for (const block of message.content) {
        if (block.type === 'tool_result') {
          parts.push(buildFunctionResponsePart(block, toolNameByCallId));
        }
      }
      pushMergedContent(contents, 'user', parts);
      continue;
    }

    // user role
    const parts: Array<Record<string, unknown>> = [];
    for (const block of message.content) {
      if (block.type === 'text') {
        parts.push({ text: block.text });
      } else if (block.type === 'image_url') {
        parts.push(buildImagePart(block));
      } else if (block.type === 'tool_result') {
        parts.push(buildFunctionResponsePart(block, toolNameByCallId));
      }
    }
    pushMergedContent(contents, 'user', parts);
  }

  if (contents.length === 0) {
    throw new GatewayError({
      message: 'Gemini request must contain at least one non-system message',
      status: 400,
      type: 'invalid_request_error',
      code: 'invalid_request_error',
      param: 'messages',
      failureKind: 'client_error',
    });
  }

  const body: Record<string, unknown> = {
    contents,
  };

  if (systemParts.length > 0) {
    body.systemInstruction = { parts: systemParts };
  }

  const hasTools = Boolean(request.tools && request.tools.length > 0);
  if (request.tools && request.tools.length > 0) {
    const functionDeclarations = request.tools.map((tool) => {
      const decl: Record<string, unknown> = {
        name: tool.name,
      };
      if (tool.description !== undefined) {
        decl.description = tool.description;
      }
      const sanitizedParams = sanitizeGeminiSchema(tool.inputSchema);
      if (sanitizedParams !== undefined) {
        decl.parameters = sanitizedParams;
      }
      return decl;
    });
    body.tools = [{ functionDeclarations }];
  }

  if (hasTools && request.toolChoice !== undefined) {
    if (request.toolChoice === 'auto') {
      body.toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
    } else if (request.toolChoice === 'none') {
      body.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
    } else if (request.toolChoice === 'required') {
      body.toolConfig = { functionCallingConfig: { mode: 'ANY' } };
    } else {
      body.toolConfig = {
        functionCallingConfig: {
          mode: 'ANY',
          allowedFunctionNames: [request.toolChoice.name],
        },
      };
    }
  }

  const generationConfig: Record<string, unknown> = {};
  if (request.temperature !== undefined) {
    generationConfig.temperature = request.temperature;
  }
  if (request.topP !== undefined) {
    generationConfig.topP = request.topP;
  }
  if (request.maxTokens !== undefined) {
    generationConfig.maxOutputTokens = request.maxTokens;
  }
  if (request.stopSequences && request.stopSequences.length > 0) {
    generationConfig.stopSequences = request.stopSequences;
  }
  if (request.responseFormat !== undefined) {
    if (request.responseFormat.type === 'json_object') {
      generationConfig.responseMimeType = 'application/json';
    } else if (request.responseFormat.type === 'json_schema') {
      generationConfig.responseMimeType = 'application/json';
      const rawJsonSchema = request.responseFormat.jsonSchema;
      const targetSchema =
        isRecord(rawJsonSchema.schema) &&
        !('type' in rawJsonSchema) &&
        !('properties' in rawJsonSchema)
          ? rawJsonSchema.schema
          : rawJsonSchema;
      const sanitizedResponseSchema = sanitizeGeminiSchema(targetSchema);
      if (sanitizedResponseSchema !== undefined) {
        generationConfig.responseSchema = sanitizedResponseSchema;
      }
    }
  }

  if (Object.keys(generationConfig).length > 0) {
    body.generationConfig = generationConfig;
  }

  return body;
}

function unwrapGeminiErrorObject(parsed: unknown): Record<string, unknown> | undefined {
  if (Array.isArray(parsed)) {
    const first = parsed[0];
    if (isRecord(first) && isRecord(first.error)) {
      return first.error;
    }
    return undefined;
  }
  if (isRecord(parsed) && isRecord(parsed.error)) {
    return parsed.error;
  }
  return undefined;
}

function hasGeminiApiKeyErrorDetail(errObj: Record<string, unknown>): boolean {
  if (!Array.isArray(errObj.details)) {
    return false;
  }
  for (const detail of errObj.details) {
    if (!isRecord(detail) || typeof detail.reason !== 'string') {
      continue;
    }
    const reason = detail.reason.toUpperCase();
    if (reason === 'API_KEY_INVALID' || reason === 'API_KEY_EXPIRED') {
      return true;
    }
  }
  return false;
}

function mapGeminiErrorPayload(
  errObj: Record<string, unknown>,
  providerId: string,
  model: string,
  credentialLabel: string,
  httpStatus?: number,
  retryAfterHeader?: string | null,
): GatewayError {
  const message = typeof errObj.message === 'string' ? errObj.message : undefined;
  const rawCode = typeof errObj.code === 'number' ? errObj.code : httpStatus;
  const rawStatus = typeof errObj.status === 'string' ? errObj.status.toUpperCase() : undefined;

  if (rawCode === 429 || rawStatus === 'RESOURCE_EXHAUSTED') {
    return new GatewayError({
      message: message ?? 'Upstream provider rate limited',
      status: 429,
      type: 'rate_limit_error',
      code: 'upstream_rate_limited',
      failureKind: 'rate_limit',
      retryAfterMs: parseRetryAfterMs(retryAfterHeader),
      providerId,
      model,
      credentialLabel,
      upstreamStatus: rawCode ?? 429,
    });
  }

  if (rawCode === 401 || rawStatus === 'UNAUTHENTICATED') {
    return new GatewayError({
      message: message ?? 'Upstream authentication failed',
      status: 502,
      type: 'authentication_error',
      code: 'upstream_authentication_error',
      failureKind: 'auth_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: rawCode ?? 401,
    });
  }

  if (rawCode === 403 || rawStatus === 'PERMISSION_DENIED') {
    return new GatewayError({
      message: message ?? 'Upstream permission denied',
      status: 502,
      type: 'permission_error',
      code: 'upstream_permission_error',
      failureKind: 'auth_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: rawCode ?? 403,
    });
  }

  if ((rawCode === 400 || rawStatus === 'INVALID_ARGUMENT') && hasGeminiApiKeyErrorDetail(errObj)) {
    return new GatewayError({
      message: message ?? 'Upstream authentication failed',
      status: 502,
      type: 'authentication_error',
      code: 'upstream_authentication_error',
      failureKind: 'auth_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: rawCode ?? 400,
    });
  }

  if (rawCode === 400 || rawStatus === 'INVALID_ARGUMENT' || rawStatus === 'FAILED_PRECONDITION') {
    return new GatewayError({
      message: message ?? 'Invalid request sent to Gemini API',
      status: 400,
      type: 'invalid_request_error',
      code: rawStatus ? rawStatus.toLowerCase() : 'invalid_request_error',
      failureKind: 'client_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: rawCode ?? 400,
    });
  }

  if (rawCode === 404 || rawStatus === 'NOT_FOUND') {
    return new GatewayError({
      message: message ?? 'Requested Gemini resource not found',
      status: 404,
      type: 'not_found_error',
      code: 'upstream_not_found',
      failureKind: 'client_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: rawCode ?? 404,
    });
  }

  if (rawCode === 413) {
    return new GatewayError({
      message: message ?? 'Request payload too large for Gemini API',
      status: 413,
      type: 'invalid_request_error',
      code: 'payload_too_large',
      failureKind: 'client_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: 413,
    });
  }

  if (rawCode === 422) {
    return new GatewayError({
      message: message ?? 'Unprocessable entity sent to Gemini API',
      status: 422,
      type: 'invalid_request_error',
      code: 'unprocessable_entity',
      failureKind: 'client_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: 422,
    });
  }

  if (rawCode === 504 || rawStatus === 'DEADLINE_EXCEEDED') {
    return new GatewayError({
      message: message ?? 'Upstream Gemini request timed out',
      status: 504,
      type: 'api_error',
      code: 'upstream_timeout',
      failureKind: 'timeout',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: rawCode ?? 504,
    });
  }

  if (rawCode !== undefined && rawCode >= 400 && rawCode < 500) {
    return new GatewayError({
      message: message ?? `Upstream Gemini client error (HTTP ${rawCode})`,
      status: 400,
      type: 'invalid_request_error',
      code: rawStatus ? rawStatus.toLowerCase() : 'upstream_client_error',
      failureKind: 'client_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: rawCode,
    });
  }

  return new GatewayError({
    message: message ?? `Upstream Gemini error${rawCode ? ` (HTTP ${rawCode})` : ''}`,
    status: rawCode === 503 || rawStatus === 'UNAVAILABLE' ? 503 : 502,
    type: 'api_error',
    code: 'upstream_server_error',
    failureKind: 'server_error',
    providerId,
    model,
    credentialLabel,
    upstreamStatus: rawCode,
  });
}

function mapGeminiHttpError(params: {
  status: number;
  bodyText: string;
  retryAfterHeader: string | null;
  providerId: string;
  model: string;
  credentialLabel: string;
}): GatewayError {
  if (params.bodyText.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(params.bodyText);
      const errObj = unwrapGeminiErrorObject(parsed);
      if (errObj) {
        return mapGeminiErrorPayload(
          errObj,
          params.providerId,
          params.model,
          params.credentialLabel,
          params.status,
          params.retryAfterHeader,
        );
      }
    } catch {
      // Fall through to generic HTTP error mapper.
    }
  }

  return mapUpstreamHttpError({
    status: params.status,
    bodyText: params.bodyText,
    retryAfterHeader: params.retryAfterHeader,
    providerId: params.providerId,
    model: params.model,
    credentialLabel: params.credentialLabel,
  });
}

function parseGeminiResponse(
  payload: unknown,
  fallbackId: string,
  fallbackModel: string,
): CanonicalResponse {
  if (!isRecord(payload)) {
    throw new GatewayError({
      message: 'Gemini returned a malformed JSON response',
      status: 502,
      type: 'api_error',
      code: 'upstream_invalid_response',
      failureKind: 'server_error',
    });
  }

  const id = typeof payload.responseId === 'string' ? payload.responseId : fallbackId;
  const model = typeof payload.modelVersion === 'string' ? payload.modelVersion : fallbackModel;
  const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
  const firstCandidate = isRecord(candidates[0]) ? candidates[0] : undefined;
  const candidateContent =
    firstCandidate && isRecord(firstCandidate.content) ? firstCandidate.content : undefined;
  const rawParts =
    candidateContent && Array.isArray(candidateContent.parts) ? candidateContent.parts : [];

  const content: CanonicalContentBlock[] = [];
  for (const part of rawParts) {
    if (!isRecord(part)) {
      continue;
    }

    if (part.thought === true && typeof part.text === 'string') {
      const signature =
        typeof part.thoughtSignature === 'string' ? part.thoughtSignature : undefined;
      content.push(
        signature !== undefined
          ? { type: 'thinking', thinking: part.text, signature }
          : { type: 'thinking', thinking: part.text },
      );
      continue;
    }

    if (part.thought !== true && typeof part.text === 'string' && part.text.length > 0) {
      content.push({ type: 'text', text: part.text });
      continue;
    }

    if (isRecord(part.functionCall) && typeof part.functionCall.name === 'string') {
      const callId =
        typeof part.functionCall.id === 'string' && part.functionCall.id.length > 0
          ? part.functionCall.id
          : generateGeminiToolCallId();
      const args = isRecord(part.functionCall.args) ? part.functionCall.args : {};
      content.push({
        type: 'tool_use',
        id: callId,
        name: part.functionCall.name,
        input: args,
      });
    }
  }

  const hasToolCalls = content.some((block) => block.type === 'tool_use');
  const finishReason =
    !firstCandidate && hasPromptBlockReason(payload)
      ? 'content_filter'
      : mapFinishReason(firstCandidate?.finishReason, hasToolCalls);
  const usage = parseUsageMetadata(payload.usageMetadata) ?? { inputTokens: 0, outputTokens: 0 };

  return {
    id,
    model,
    content,
    finishReason,
    usage,
  };
}

export class GeminiUpstreamAdapter implements UpstreamAdapter {
  readonly supportedTypes: readonly ProviderType[] = ['gemini'];

  async invoke(request: CanonicalRequest, ctx: UpstreamAdapterContext): Promise<CanonicalResponse> {
    if (ctx.signal.aborted) {
      throw normalizeTransportError(
        ctx.signal.reason,
        ctx.signal,
        false,
        ctx.providerId,
        request.model,
        ctx.credential.label,
      );
    }

    const body = buildGeminiRequestBody({ ...request, stream: false });
    const fetchFn = ctx.fetchImpl ?? fetch;
    const connectTimeoutMs = resolveProviderConnectTimeoutMs(ctx.providerConfig, ctx.serverConfig);
    const abortState = createAttemptAbortState(
      ctx.signal,
      connectTimeoutMs,
      ctx.serverConfig.requestTimeoutMs,
    );

    try {
      const response = await fetchFn(
        buildGeminiUrl(ctx.providerConfig.baseUrl, request.model, false),
        {
          method: 'POST',
          headers: buildGeminiHeaders(ctx.providerConfig, ctx.credential.apiKey, false),
          body: JSON.stringify(body),
          signal: abortState.controller.signal,
        },
      );

      abortState.clearConnectTimer();

      if (!response.ok) {
        const bodyText = await readTextCapped(response, MAX_ERROR_BODY_BYTES);
        throw mapGeminiHttpError({
          status: response.status,
          bodyText,
          retryAfterHeader: response.headers.get('retry-after'),
          providerId: ctx.providerId,
          model: request.model,
          credentialLabel: ctx.credential.label,
        });
      }

      let rawJson: unknown;
      try {
        rawJson = await response.json();
      } catch (error) {
        throw new GatewayError({
          message: 'Gemini returned invalid JSON response',
          status: 502,
          type: 'api_error',
          code: 'upstream_invalid_json',
          failureKind: 'server_error',
          providerId: ctx.providerId,
          model: request.model,
          credentialLabel: ctx.credential.label,
          cause: error,
        });
      }

      return parseGeminiResponse(rawJson, `gemini-${request.requestId}`, request.model);
    } catch (error) {
      throw normalizeTransportError(
        error,
        ctx.signal,
        abortState.didTimeout(),
        ctx.providerId,
        request.model,
        ctx.credential.label,
      );
    } finally {
      abortState.cleanup();
    }
  }

  async invokeStream(
    request: CanonicalRequest,
    ctx: UpstreamAdapterContext,
  ): Promise<AsyncIterable<CanonicalStreamEvent>> {
    if (ctx.signal.aborted) {
      throw normalizeTransportError(
        ctx.signal.reason,
        ctx.signal,
        false,
        ctx.providerId,
        request.model,
        ctx.credential.label,
      );
    }

    const requestBody = buildGeminiRequestBody({ ...request, stream: true });
    const fetchFn = ctx.fetchImpl ?? fetch;
    const connectTimeoutMs = resolveProviderConnectTimeoutMs(ctx.providerConfig, ctx.serverConfig);
    const abortState = createAttemptAbortState(ctx.signal, connectTimeoutMs);

    let response: Response;
    try {
      response = await fetchFn(buildGeminiUrl(ctx.providerConfig.baseUrl, request.model, true), {
        method: 'POST',
        headers: buildGeminiHeaders(ctx.providerConfig, ctx.credential.apiKey, true),
        body: JSON.stringify(requestBody),
        signal: abortState.controller.signal,
      });

      abortState.clearConnectTimer();

      if (!response.ok) {
        const bodyText = await readTextCapped(response, MAX_ERROR_BODY_BYTES);
        abortState.cleanup();
        throw mapGeminiHttpError({
          status: response.status,
          bodyText,
          retryAfterHeader: response.headers.get('retry-after'),
          providerId: ctx.providerId,
          model: request.model,
          credentialLabel: ctx.credential.label,
        });
      }

      if (!response.body) {
        abortState.cleanup();
        throw new GatewayError({
          message: 'Gemini returned an empty streaming response body',
          status: 502,
          type: 'api_error',
          code: 'upstream_empty_body',
          failureKind: 'server_error',
          providerId: ctx.providerId,
          model: request.model,
          credentialLabel: ctx.credential.label,
        });
      }
    } catch (error) {
      abortState.cleanup();
      throw normalizeTransportError(
        error,
        ctx.signal,
        abortState.didTimeout(),
        ctx.providerId,
        request.model,
        ctx.credential.label,
      );
    }

    const body = response.body;
    const providerId = ctx.providerId;
    const credentialLabel = ctx.credential.label;
    const requestModel = request.model;
    const fallbackId = `gemini-${request.requestId}`;

    async function* streamGenerator(): AsyncIterable<CanonicalStreamEvent> {
      let started = false;
      let toolIndex = 0;
      let sawToolCall = false;
      let finishReason: CanonicalFinishReason = 'stop';

      try {
        for await (const frame of parseSseStream(body, abortState.controller.signal)) {
          const data = frame.data.trim();
          if (data.length === 0 || data === '[DONE]') {
            continue;
          }

          let parsed: unknown;
          try {
            parsed = JSON.parse(data);
          } catch (error) {
            throw new GatewayError({
              message: 'Gemini returned malformed JSON inside SSE frame',
              status: 502,
              type: 'api_error',
              code: 'upstream_invalid_sse_json',
              failureKind: 'server_error',
              providerId,
              model: requestModel,
              credentialLabel,
              cause: error,
            });
          }

          const errObj = unwrapGeminiErrorObject(parsed);
          if (errObj) {
            throw mapGeminiErrorPayload(errObj, providerId, requestModel, credentialLabel);
          }

          if (!isRecord(parsed)) {
            continue;
          }

          if (!started) {
            started = true;
            yield {
              type: 'message_start',
              id: typeof parsed.responseId === 'string' ? parsed.responseId : fallbackId,
              model: typeof parsed.modelVersion === 'string' ? parsed.modelVersion : requestModel,
            };
          }

          const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
          const firstCandidate = isRecord(candidates[0]) ? candidates[0] : undefined;
          if (firstCandidate) {
            const candidateContent = isRecord(firstCandidate.content)
              ? firstCandidate.content
              : undefined;
            const rawParts =
              candidateContent && Array.isArray(candidateContent.parts)
                ? candidateContent.parts
                : [];

            for (const part of rawParts) {
              if (!isRecord(part)) {
                continue;
              }

              if (part.thought === true && typeof part.text === 'string') {
                const signature =
                  typeof part.thoughtSignature === 'string' ? part.thoughtSignature : undefined;
                if (part.text.length > 0 || signature !== undefined) {
                  yield signature !== undefined
                    ? { type: 'reasoning_delta', text: part.text, signature }
                    : { type: 'reasoning_delta', text: part.text };
                }
                continue;
              }

              if (part.thought !== true && typeof part.text === 'string' && part.text.length > 0) {
                yield { type: 'text_delta', text: part.text };
                continue;
              }

              if (isRecord(part.functionCall) && typeof part.functionCall.name === 'string') {
                sawToolCall = true;
                const callId =
                  typeof part.functionCall.id === 'string' && part.functionCall.id.length > 0
                    ? part.functionCall.id
                    : generateGeminiToolCallId();
                const args = isRecord(part.functionCall.args) ? part.functionCall.args : {};
                const currentIndex = toolIndex;
                toolIndex += 1;

                yield {
                  type: 'tool_call_start',
                  index: currentIndex,
                  id: callId,
                  name: part.functionCall.name,
                };
                yield {
                  type: 'tool_call_delta',
                  index: currentIndex,
                  argumentsDelta: JSON.stringify(args),
                };
                yield {
                  type: 'tool_call_end',
                  index: currentIndex,
                };
              }
            }

            if (typeof firstCandidate.finishReason === 'string') {
              finishReason = mapFinishReason(firstCandidate.finishReason, sawToolCall);
            }
          } else if (hasPromptBlockReason(parsed)) {
            finishReason = 'content_filter';
          }

          const usage = parseUsageMetadata(parsed.usageMetadata);
          if (usage) {
            yield { type: 'usage', usage };
          }
        }

        if (started) {
          yield {
            type: 'done',
            finishReason: sawToolCall ? 'tool_calls' : finishReason,
          };
        }
      } catch (error) {
        throw normalizeTransportError(
          error,
          ctx.signal,
          abortState.didTimeout(),
          providerId,
          requestModel,
          credentialLabel,
        );
      } finally {
        abortState.cleanup();
      }
    }

    return streamGenerator();
  }
}
