import type { GenerateOptions, KnownContentBlock, RequestMessage } from './dsh-llm-types.js';

export interface SerializedPrompt {
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly hasTools: boolean;
}

const TOOL_BRIDGE_SYSTEM_DIRECTIVE = [
  '[DSH Runtime Tool Bridge]',
  '- You are serving as the model backend for DeepSeek Harness (DSH).',
  '- When you need to inspect files, run code, or execute actions, call ONLY the tools provided by the `dsh_bridge` MCP server.',
  '- NEVER invoke any built-in shell, file, search, or subagent tools native to the local CLI.',
  '- Calling a `dsh_bridge` tool immediately hands the call back to DSH; wait for the host to return the tool result on the next turn.',
].join('\n');

export function serializeGenerateOptions(options: GenerateOptions): SerializedPrompt {
  const systemParts: string[] = [];
  if (typeof options.system === 'string' && options.system.trim()) {
    systemParts.push(options.system.trim());
  }

  const nonSystemMessages: RequestMessage[] = [];
  for (const msg of options.messages) {
    if (msg.role === 'system') {
      const rendered = renderMessageContent(msg.content, { skipReasoning: true });
      if (rendered.trim()) {
        systemParts.push(rendered.trim());
      }
      continue;
    }
    nonSystemMessages.push(msg);
  }

  const hasTools = Array.isArray(options.tools) && options.tools.length > 0;
  if (hasTools) {
    systemParts.push(TOOL_BRIDGE_SYSTEM_DIRECTIVE);
  }

  const systemPrompt = systemParts.join('\n\n');

  if (nonSystemMessages.length === 1 && nonSystemMessages[0].role === 'user') {
    const singleText = renderMessageContent(nonSystemMessages[0].content, { skipReasoning: true }).trim();
    return {
      systemPrompt,
      userPrompt: singleText,
      hasTools,
    };
  }

  const transcriptParts: string[] = [];
  for (const msg of nonSystemMessages) {
    if (msg.role === 'developer') {
      const body = renderMessageContent(msg.content, { skipReasoning: true }).trim();
      if (body) {
        transcriptParts.push(`<developer>\n${body}\n</developer>`);
      }
      continue;
    }

    if (msg.role === 'user') {
      const body = renderMessageContent(msg.content, { skipReasoning: true }).trim();
      if (body) {
        transcriptParts.push(`<user>\n${body}\n</user>`);
      }
      continue;
    }

    if (msg.role === 'assistant') {
      const body = renderMessageContent(msg.content, { skipReasoning: true }).trim();
      if (body) {
        transcriptParts.push(`<assistant>\n${body}\n</assistant>`);
      }
      continue;
    }

    if (msg.role === 'tool') {
      const callId =
        (typeof msg.source?.callId === 'string' && msg.source.callId)
        || (typeof msg.toolCallId === 'string' && msg.toolCallId)
        || '';
      const isError = Boolean(msg.isError || msg.source?.isError);
      const body = renderMessageContent(msg.content, { skipReasoning: true }).trim();
      transcriptParts.push(
        `<tool_result${callId ? ` call_id="${escapeAttr(callId)}"` : ''} is_error="${isError ? 'true' : 'false'}">\n${body || '(empty output)'}\n</tool_result>`,
      );
    }
  }

  if (transcriptParts.length > 0) {
    transcriptParts.push('Continue as the assistant responding to the latest user message or tool result above.');
  }

  return {
    systemPrompt,
    userPrompt: transcriptParts.join('\n\n'),
    hasTools,
  };
}

function renderMessageContent(
  content: RequestMessage['content'],
  opts: { skipReasoning: boolean },
): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }

  const parts: string[] = [];
  for (const rawBlock of content) {
    if (!rawBlock || typeof rawBlock !== 'object') continue;
    const block = rawBlock as KnownContentBlock;
    switch (block.type) {
      case 'reasoning': {
        if (!opts.skipReasoning && typeof block.text === 'string' && block.text.trim()) {
          parts.push(`<reasoning>\n${block.text.trim()}\n</reasoning>`);
        }
        break;
      }
      case 'text': {
        if (typeof block.text === 'string' && block.text.length > 0) {
          parts.push(block.text);
        }
        break;
      }
      case 'tool-call': {
        const idAttr = typeof block.id === 'string' && block.id ? ` id="${escapeAttr(block.id)}"` : '';
        const nameAttr = typeof block.name === 'string' && block.name ? ` name="${escapeAttr(block.name)}"` : '';
        const args = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {});
        parts.push(`<tool_call${idAttr}${nameAttr}>${args}</tool_call>`);
        break;
      }
      case 'tool-addition': {
        if (typeof block.toolName === 'string' && block.toolName) {
          parts.push(`[Tool enabled: ${block.toolName}]`);
        }
        break;
      }
      case 'tool-removal': {
        if (typeof block.toolName === 'string' && block.toolName) {
          parts.push(`[Tool disabled: ${block.toolName}]`);
        }
        break;
      }
      case 'image': {
        const att = block.attachment;
        const name = att?.filename || att?.name || 'image';
        const path = att?.path || att?.filePath;
        const media = att?.mediaType || att?.mimeType;
        const meta = [media, path ? `path=${path}` : undefined, block.offloaded ? 'offloaded' : undefined]
          .filter(Boolean)
          .join(', ');
        parts.push(`[Image attachment: ${name}${meta ? ` (${meta})` : ''}]`);
        break;
      }
      case 'file': {
        const att = block.attachment;
        const name = att?.filename || att?.name || 'file';
        const path = att?.path || att?.filePath;
        const bytes = att?.bytes ?? att?.size;
        const meta = [bytes !== undefined ? `${bytes} bytes` : undefined, path ? `path=${path}` : undefined]
          .filter(Boolean)
          .join(', ');
        parts.push(`[File attachment: ${name}${meta ? ` (${meta})` : ''}]`);
        break;
      }
      default: {
        const rec = rawBlock as Record<string, unknown>;
        if (typeof rec.text === 'string' && rec.text) {
          parts.push(rec.text);
        }
        break;
      }
    }
  }
  return parts.join('\n');
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

export function applyStopSequences(
  text: string,
  stopSequences: readonly string[] | undefined,
): { truncated: boolean; text: string; matchedStop?: string } {
  if (!stopSequences || stopSequences.length === 0 || !text) {
    return { truncated: false, text };
  }
  let earliestIndex = -1;
  let matchedStop: string | undefined;
  for (const seq of stopSequences) {
    if (!seq) continue;
    const idx = text.indexOf(seq);
    if (idx !== -1 && (earliestIndex === -1 || idx < earliestIndex)) {
      earliestIndex = idx;
      matchedStop = seq;
    }
  }
  if (earliestIndex === -1) {
    return { truncated: false, text };
  }
  return {
    truncated: true,
    text: text.slice(0, earliestIndex),
    matchedStop,
  };
}

export interface StopSequenceFilter {
  push(chunk: string): { emit: string; hitStop: boolean };
  flush(): string;
}

export function createStopSequenceFilter(stopSequences: readonly string[] | undefined): StopSequenceFilter {
  const stops = (stopSequences ?? []).filter((s) => s.length > 0);
  if (stops.length === 0) {
    return {
      push: (chunk: string) => ({ emit: chunk, hitStop: false }),
      flush: () => '',
    };
  }
  const maxKeep = stops.reduce((max, s) => Math.max(max, s.length - 1), 0);
  let pending = '';
  let stopped = false;

  return {
    push(chunk: string) {
      if (stopped || !chunk) {
        return { emit: '', hitStop: stopped };
      }
      pending += chunk;
      const check = applyStopSequences(pending, stops);
      if (check.truncated) {
        stopped = true;
        pending = '';
        return { emit: check.text, hitStop: true };
      }
      if (maxKeep === 0) {
        const out = pending;
        pending = '';
        return { emit: out, hitStop: false };
      }
      if (pending.length > maxKeep) {
        const cut = pending.length - maxKeep;
        const out = pending.slice(0, cut);
        pending = pending.slice(cut);
        return { emit: out, hitStop: false };
      }
      return { emit: '', hitStop: false };
    },
    flush() {
      if (stopped || !pending) return '';
      const out = pending;
      pending = '';
      return out;
    },
  };
}
