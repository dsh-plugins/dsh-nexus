import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { ToolSchema } from '../providers/dsh-llm-types.js';

export interface CapturedToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

export interface BridgeToolServerOptions {
  readonly coalesceMs?: number;
  readonly maxCoalesceMs?: number;
  readonly serverName?: string;
}

interface MappedBridgeTool {
  readonly bridgeName: string;
  readonly originalName: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

interface HeldCallResponder {
  respond: () => void;
}

interface SseClient {
  readonly id: string;
  readonly res: ServerResponse;
}

const SAFE_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * Ephemeral caller-authenticated loopback MCP bridge bound per single model request.
 * Exposes DSH's ToolSchema[] to the external CLI via Streamable HTTP (/mcp) and Legacy SSE
 * (/mcp/sse + /mcp/messages), intercepts every tools/call without executing anything locally,
 * coalesces concurrent parallel tool calls in one batch, and hands them back to DSH.
 */
export class BridgeToolServer {
  private readonly tokenValue = randomBytes(24).toString('hex');
  private readonly coalesceMs: number;
  private readonly maxCoalesceMs: number;
  private readonly serverName: string;
  private readonly bridgeTools: MappedBridgeTool[] = [];
  private readonly bridgeToOriginal = new Map<string, string>();
  private readonly captured: CapturedToolCall[] = [];
  private readonly heldResponders: HeldCallResponder[] = [];
  private readonly sseClients = new Map<string, SseClient>();

  private server: Server | undefined;
  private boundPort = 0;
  private closed = false;
  private coalesceTimer: NodeJS.Timeout | undefined;
  private firstCaptureAt = 0;
  private settled = false;
  private resolveWait: ((calls: CapturedToolCall[]) => void) | undefined;
  private rejectWait: ((err: Error) => void) | undefined;
  private readonly waitPromise: Promise<CapturedToolCall[]>;

  constructor(tools: readonly ToolSchema[], options: BridgeToolServerOptions = {}) {
    this.coalesceMs = options.coalesceMs ?? 60;
    this.maxCoalesceMs = options.maxCoalesceMs ?? 150;
    this.serverName = options.serverName ?? 'dsh_bridge';

    const usedNames = new Set<string>();
    for (let i = 0; i < tools.length; i += 1) {
      const tool = tools[i];
      let candidate = SAFE_TOOL_NAME_RE.test(tool.name)
        ? tool.name
        : `tool_${i}_${tool.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)}`;
      if (!candidate) candidate = `tool_${i}`;
      let suffix = 1;
      while (usedNames.has(candidate)) {
        const tag = `_${suffix++}`;
        candidate = `${candidate.slice(0, Math.max(1, 64 - tag.length))}${tag}`;
      }
      usedNames.add(candidate);
      this.bridgeToOriginal.set(candidate, tool.name);
      this.bridgeTools.push({
        bridgeName: candidate,
        originalName: tool.name,
        description: tool.description || tool.name,
        inputSchema: normalizeInputSchema(tool.parameters),
      });
    }

    this.waitPromise = new Promise<CapturedToolCall[]>((resolve, reject) => {
      this.resolveWait = resolve;
      this.rejectWait = reject;
    });
    // Prevent unhandled rejection if caller doesn't await waitForCapturedCalls before stop()
    this.waitPromise.catch(() => {});
  }

  get token(): string {
    return this.tokenValue;
  }

  get url(): string {
    if (!this.boundPort) {
      throw new Error('BridgeToolServer has not started listening');
    }
    return `http://127.0.0.1:${this.boundPort}/mcp`;
  }

  async start(): Promise<void> {
    if (this.server) return;
    if (this.closed) throw new Error('BridgeToolServer is already closed');

    const server = createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
        }
      });
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          rejectListen(new Error('Failed to bind BridgeToolServer port'));
          return;
        }
        this.boundPort = addr.port;
        this.server = server;
        resolveListen();
      });
    });
  }

  async stop(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = undefined;
    }
    this.flushHeldResponders();
    if (!this.settled) {
      this.settled = true;
      if (this.captured.length > 0) {
        this.resolveWait?.([...this.captured]);
      } else {
        this.rejectWait?.(new Error('BridgeToolServer stopped before capturing tool calls'));
      }
    }
    for (const client of this.sseClients.values()) {
      try {
        client.res.end();
      } catch {
        // ignore close errors
      }
    }
    this.sseClients.clear();
    const srv = this.server;
    this.server = undefined;
    this.boundPort = 0;
    if (srv) {
      srv.closeAllConnections?.();
      await new Promise<void>((resolveClose) => {
        srv.close(() => resolveClose());
      });
    }
  }

  hasCapturedCalls(): boolean {
    return this.captured.length > 0;
  }

  getCapturedCalls(): CapturedToolCall[] {
    return [...this.captured];
  }

  waitForCapturedCalls(): Promise<CapturedToolCall[]> {
    return this.waitPromise;
  }

  resolveOriginalToolName(rawName: string): string | undefined {
    const trimmed = rawName.trim();
    if (!trimmed) return undefined;
    const direct = this.bridgeToOriginal.get(trimmed);
    if (direct !== undefined) return direct;

    // Strip standard MCP prefixes emitted by Claude Code / CLI transports
    const prefixes = [
      `mcp__${this.serverName}__`,
      `mcp__dsh-bridge__`,
      `mcp__dsh_bridge__`,
      `${this.serverName}__`,
      `${this.serverName}/`,
      `${this.serverName}:`,
    ];
    for (const prefix of prefixes) {
      if (trimmed.startsWith(prefix)) {
        const stripped = trimmed.slice(prefix.length);
        const mapped = this.bridgeToOriginal.get(stripped);
        if (mapped !== undefined) return mapped;
      }
    }
    return undefined;
  }

  /**
   * Used when an assistant stream frame directly discloses native tool_use calls
   * before HTTP MCP invocation finishes.
   */
  recordExternalCapture(calls: readonly { id?: string; name: string; arguments: unknown }[]): CapturedToolCall[] {
    const accepted: CapturedToolCall[] = [];
    for (const call of calls) {
      const originalName = this.resolveOriginalToolName(call.name);
      if (!originalName) continue;
      const recorded: CapturedToolCall = {
        id: call.id?.trim() || `call_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
        name: originalName,
        arguments: serializeToolArguments(call.arguments),
      };
      this.captured.push(recorded);
      accepted.push(recorded);
    }
    if (accepted.length > 0 && !this.settled) {
      this.settled = true;
      if (this.coalesceTimer) {
        clearTimeout(this.coalesceTimer);
        this.coalesceTimer = undefined;
      }
      this.flushHeldResponders();
      this.resolveWait?.([...this.captured]);
    }
    return accepted;
  }

  private authenticate(req: IncomingMessage, url: URL): boolean {
    const auth = req.headers.authorization;
    const bearer = auth?.startsWith('Bearer ') ? auth.slice(7).trim() : undefined;
    const queryToken = url.searchParams.get('token')?.trim();
    const supplied = bearer || queryToken;
    return Boolean(supplied && supplied === this.tokenValue);
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (!this.authenticate(req, url)) {
      sendJson(res, 401, { error: 'Unauthorized: invalid or missing bridge token' });
      return;
    }

    if (url.pathname === '/mcp/sse' && req.method === 'GET') {
      const clientId = randomUUID();
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      this.sseClients.set(clientId, { id: clientId, res });
      const msgUrl = `/mcp/messages?sessionId=${encodeURIComponent(clientId)}&token=${encodeURIComponent(this.tokenValue)}`;
      res.write(`event: endpoint\ndata: ${msgUrl}\n\n`);
      req.on('close', () => {
        this.sseClients.delete(clientId);
      });
      return;
    }

    if (url.pathname === '/mcp/messages' && req.method === 'POST') {
      const rawBody = await readRawBody(req);
      let payload: unknown;
      try {
        payload = JSON.parse(rawBody);
      } catch {
        sendJson(res, 400, { error: 'Invalid JSON body' });
        return;
      }
      const sessionId = url.searchParams.get('sessionId') ?? '';
      const sseClient = this.sseClients.get(sessionId);

      const handleOne = async (rpc: Record<string, unknown>): Promise<unknown | null> => {
        return this.processRpcMessage(rpc);
      };

      if (sseClient) {
        sendJson(res, 202, { accepted: true });
        const messages = Array.isArray(payload) ? payload : [payload];
        for (const item of messages) {
          if (!isPlainObject(item)) continue;
          const reply = await handleOne(item);
          if (reply !== null && !sseClient.res.writableEnded) {
            sseClient.res.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
          }
        }
        return;
      }

      if (Array.isArray(payload)) {
        const replies = (
          await Promise.all(payload.filter(isPlainObject).map((item) => handleOne(item)))
        ).filter((r) => r !== null);
        sendJson(res, 200, replies);
        return;
      }
      if (!isPlainObject(payload)) {
        sendJson(res, 400, { error: 'JSON-RPC payload must be an object or array' });
        return;
      }
      const reply = await handleOne(payload);
      if (reply === null) {
        res.writeHead(202);
        res.end();
      } else {
        sendJson(res, 200, reply);
      }
      return;
    }

    if (url.pathname === '/mcp' && req.method === 'POST') {
      const rawBody = await readRawBody(req);
      let payload: unknown;
      try {
        payload = JSON.parse(rawBody);
      } catch {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        });
        return;
      }
      if (Array.isArray(payload)) {
        const replies = (
          await Promise.all(
            payload.filter(isPlainObject).map((item) => this.processRpcMessage(item)),
          )
        ).filter((r) => r !== null);
        if (replies.length === 0) {
          res.writeHead(202);
          res.end();
        } else {
          sendJson(res, 200, replies);
        }
        return;
      }
      if (!isPlainObject(payload)) {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        });
        return;
      }
      const reply = await this.processRpcMessage(payload);
      if (reply === null) {
        res.writeHead(202);
        res.end();
      } else {
        sendJson(res, 200, reply);
      }
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  }

  private async processRpcMessage(rpc: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const id = rpc.id as string | number | null | undefined;
    const method = typeof rpc.method === 'string' ? rpc.method : '';
    const params = isPlainObject(rpc.params) ? rpc.params : {};

    if (!method) {
      return id === undefined
        ? null
        : { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request: missing method' } };
    }

    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return null;
    }

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id: id ?? null,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: this.serverName, version: '1.0.0' },
        },
      };
    }

    if (method === 'ping') {
      return {
        jsonrpc: '2.0',
        id: id ?? null,
        result: {},
      };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id: id ?? null,
        result: {
          tools: this.bridgeTools.map((t) => ({
            name: t.bridgeName,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        },
      };
    }

    if (method === 'tools/call') {
      const rawName = typeof params.name === 'string' ? params.name : '';
      const originalName = this.resolveOriginalToolName(rawName);
      if (!originalName) {
        return {
          jsonrpc: '2.0',
          id: id ?? null,
          error: { code: -32602, message: `Unknown bridged tool: ${rawName}` },
        };
      }

      const call: CapturedToolCall = {
        id: `call_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
        name: originalName,
        arguments: serializeToolArguments(params.arguments),
      };
      this.captured.push(call);

      const responseReady = new Promise<void>((resolveRespond) => {
        this.heldResponders.push({ respond: resolveRespond });
      });

      this.scheduleCoalesceSettle();
      await responseReady;

      return {
        jsonrpc: '2.0',
        id: id ?? null,
        result: {
          content: [
            {
              type: 'text',
              text: '[DSH_TOOL_HANDOFF] Tool call captured by DSH runtime; awaiting host execution.',
            },
          ],
          isError: true,
        },
      };
    }

    return id === undefined
      ? null
      : { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  private scheduleCoalesceSettle(): void {
    if (this.settled || this.closed) {
      this.flushHeldResponders();
      return;
    }
    const now = Date.now();
    if (!this.firstCaptureAt) {
      this.firstCaptureAt = now;
    }
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer);
    }
    const elapsed = now - this.firstCaptureAt;
    const remainingCap = Math.max(0, this.maxCoalesceMs - elapsed);
    const delay = Math.min(this.coalesceMs, remainingCap);
    this.coalesceTimer = setTimeout(() => {
      this.coalesceTimer = undefined;
      if (!this.settled) {
        this.settled = true;
        this.resolveWait?.([...this.captured]);
      }
      this.flushHeldResponders();
    }, delay);
    this.coalesceTimer.unref?.();
  }

  private flushHeldResponders(): void {
    while (this.heldResponders.length > 0) {
      const responder = this.heldResponders.shift();
      responder?.respond();
    }
  }
}

function normalizeInputSchema(parameters: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) {
    return { type: 'object', properties: {} };
  }
  if (!parameters.type) {
    return { type: 'object', properties: {}, ...parameters };
  }
  return parameters;
}

export function serializeToolArguments(args: unknown): string {
  if (typeof args === 'string') {
    const trimmed = args.trim();
    if (!trimmed) return '{}';
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return JSON.stringify(parsed);
      }
      return JSON.stringify({ value: parsed });
    } catch {
      return JSON.stringify({ raw: args });
    }
  }
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    return JSON.stringify(args);
  }
  if (args === undefined || args === null) {
    return '{}';
  }
  return JSON.stringify({ value: args });
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readRawBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
