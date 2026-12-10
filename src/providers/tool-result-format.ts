import type { McpToolCallResultPayload, McpToolResultContent } from '../bridge/mcp-tool-bridge.js';
import type { ImageBlock, KnownContentBlock, RequestMessage, ToolSchema } from './dsh-llm-types.js';
import { getToolMessageCallId } from './prompt-serializer.js';

export interface ResolvedImageData {
  readonly base64: string;
  readonly mediaType: string;
}

export interface ParsedToolResultMessage {
  readonly callId: string;
  readonly isError: boolean;
  readonly text: string;
  readonly images: readonly ImageBlock[];
}

export type CodexDynamicToolContentItem =
  | { readonly type: 'inputText'; readonly text: string }
  | { readonly type: 'inputImage'; readonly imageUrl: string };

export interface CodexDynamicToolResponse {
  readonly contentItems: readonly CodexDynamicToolContentItem[];
  readonly success: boolean;
}

export interface CodexDynamicToolSpec {
  readonly type: 'function';
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly deferLoading?: boolean;
}

export interface MappedCodexDynamicTools {
  readonly specs: readonly CodexDynamicToolSpec[];
  readonly dynamicToOriginal: ReadonlyMap<string, string>;
}

const SAFE_DYNAMIC_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function buildCodexDynamicToolSpecs(tools: readonly ToolSchema[]): MappedCodexDynamicTools {
  const specs: CodexDynamicToolSpec[] = [];
  const dynamicToOriginal = new Map<string, string>();
  const usedNames = new Set<string>();

  for (let i = 0; i < tools.length; i += 1) {
    const tool = tools[i];
    let candidate = SAFE_DYNAMIC_TOOL_NAME_RE.test(tool.name)
      ? tool.name
      : `tool_${i}_${tool.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)}`;
    if (!candidate) candidate = `tool_${i}`;
    let suffix = 1;
    while (usedNames.has(candidate)) {
      const tag = `_${suffix++}`;
      candidate = `${candidate.slice(0, Math.max(1, 64 - tag.length))}${tag}`;
    }
    usedNames.add(candidate);
    dynamicToOriginal.set(candidate, tool.name);

    const rawSchema = tool.parameters;
    const inputSchema =
      rawSchema && typeof rawSchema === 'object' && !Array.isArray(rawSchema)
        ? (rawSchema.type ? rawSchema : { type: 'object', properties: {}, ...rawSchema })
        : { type: 'object', properties: {} };

    specs.push({
      type: 'function',
      name: candidate,
      description: tool.description || tool.name,
      inputSchema,
      ...(tool.deferLoading ? { deferLoading: true } : {}),
    });
  }

  return { specs, dynamicToOriginal };
}

export function parseToolResultMessage(msg: RequestMessage): ParsedToolResultMessage {
  const callId = getToolMessageCallId(msg);
  const isError = Boolean(msg.isError || msg.source?.isError);
  const images: ImageBlock[] = [];
  const textParts: string[] = [];

  if (typeof msg.content === 'string') {
    if (msg.content.length > 0) {
      textParts.push(msg.content);
    }
  } else if (Array.isArray(msg.content)) {
    for (const rawBlock of msg.content) {
      if (!rawBlock || typeof rawBlock !== 'object') continue;
      const block = rawBlock as KnownContentBlock;
      if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
        textParts.push(block.text);
      } else if (block.type === 'image') {
        images.push(block);
      } else if (block.type === 'file') {
        const att = block.attachment;
        const name = att?.filename || att?.name || 'file';
        const path = att?.path || att?.filePath;
        textParts.push(`[File attachment: ${name}${path ? ` (path=${path})` : ''}]`);
      } else {
        const rec = rawBlock as Record<string, unknown>;
        if (typeof rec.text === 'string' && rec.text.length > 0) {
          textParts.push(rec.text);
        }
      }
    }
  }

  return {
    callId,
    isError,
    text: textParts.join('\n').trim(),
    images,
  };
}

export function toCodexDynamicToolResponse(
  parsed: ParsedToolResultMessage,
  resolvedImages: readonly ResolvedImageData[] = [],
): CodexDynamicToolResponse {
  const contentItems: CodexDynamicToolContentItem[] = [];
  if (parsed.text) {
    contentItems.push({ type: 'inputText', text: parsed.text });
  }
  for (const img of resolvedImages) {
    contentItems.push({
      type: 'inputImage',
      imageUrl: `data:${img.mediaType};base64,${img.base64}`,
    });
  }
  if (contentItems.length === 0) {
    contentItems.push({
      type: 'inputText',
      text: parsed.isError ? '(tool error with empty output)' : '(empty output)',
    });
  }
  return {
    contentItems,
    success: !parsed.isError,
  };
}

export function toMcpToolResultPayload(
  parsed: ParsedToolResultMessage,
  resolvedImages: readonly ResolvedImageData[] = [],
): McpToolCallResultPayload {
  const content: McpToolResultContent[] = [];
  if (parsed.text) {
    content.push({ type: 'text', text: parsed.text });
  }
  for (const img of resolvedImages) {
    content.push({
      type: 'image',
      data: img.base64,
      mimeType: img.mediaType,
    });
  }
  if (content.length === 0) {
    content.push({
      type: 'text',
      text: parsed.isError ? '(tool error with empty output)' : '(empty output)',
    });
  }
  return {
    content,
    isError: parsed.isError,
  };
}
