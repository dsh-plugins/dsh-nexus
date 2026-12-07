import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { FileLeaseManager, NexusCoordinator } from '../core/index.js';
import type { CallerIdentity } from '../protocol/types.js';
import type { NexusToolSpec } from './tool-catalog.js';

interface SseClient {
  id: string;
  caller: CallerIdentity;
  res: ServerResponse;
}

/**
 * Caller-Scoped Loopback MCP Server（绑定 127.0.0.1:0）：
 * - 强制要求随机加密内存 Token（URL `?token=` 或 `Authorization: Bearer`）鉴权，禁止无鉴权回退；
 * - 由 Token 确定性反查调用方 `CallerIdentity { nexusId, peerId, alias }`，从协议层杜绝伪造发送方；
 * - 同时支持 Streamable HTTP (`POST /mcp/nexus`) 与 Legacy SSE (`GET /mcp/nexus/sse` + `POST /mcp/nexus/messages`)；
 * - 提供 `/internal/lease-check` 供 AGY PreToolUse Hook 校验文件写锁。
 */
export class LoopbackMcpServer {
  private server?: Server;
  private boundPort = 0;
  private readonly toolMap = new Map<string, NexusToolSpec>();
  private readonly sseClients = new Map<string, SseClient>();

  constructor(
    private readonly coordinator: NexusCoordinator,
    private readonly leaseManager: FileLeaseManager,
    tools: readonly NexusToolSpec[],
    private readonly log: {
      info(msg: string): void;
      warn(msg: string): void;
      error(msg: string, err?: unknown): void;
    } = {
      info: (msg) => console.info(`[dsh-nexus][mcp] ${msg}`),
      warn: (msg) => console.warn(`[dsh-nexus][mcp] ${msg}`),
      error: (msg, err) => console.error(`[dsh-nexus][mcp] ${msg}`, err),
    },
  ) {
    for (const tool of tools) {
      this.toolMap.set(tool.name, tool);
    }
  }

  get baseUrl(): string {
    if (!this.boundPort) {
      throw new Error('LoopbackMcpServer 尚未启动监听。');
    }
    return `http://127.0.0.1:${this.boundPort}/mcp/nexus`;
  }

  get leaseCheckUrl(): string {
    if (!this.boundPort) {
      throw new Error('LoopbackMcpServer 尚未启动监听。');
    }
    return `http://127.0.0.1:${this.boundPort}/internal/lease-check`;
  }

  async start(): Promise<void> {
    if (this.server) return;
    const server = createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch((err) => {
        this.log.error('处理 Loopback MCP 请求异常', err);
        if (!res.headersSent) {
          sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
        }
      });
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', (err) => {
        this.log.error('LoopbackMcpServer 启动监听失败', err);
        rejectListen(err);
      });
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          rejectListen(new Error('无法获取 LoopbackMcpServer 监听端口。'));
          return;
        }
        this.boundPort = addr.port;
        this.server = server;
        this.log.info(`Caller-Scoped Loopback MCP 已监听于 127.0.0.1:${this.boundPort}`);
        resolveListen();
      });
    });
  }

  async stop(): Promise<void> {
    for (const client of this.sseClients.values()) {
      client.res.end();
    }
    this.sseClients.clear();
    if (!this.server) return;
    const srv = this.server;
    this.server = undefined;
    this.boundPort = 0;
    await new Promise<void>((resolveClose) => {
      srv.close(() => resolveClose());
    });
  }

  private authenticate(req: IncomingMessage, url: URL): CallerIdentity | undefined {
    const authHeader = req.headers.authorization;
    const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : undefined;
    const queryToken = url.searchParams.get('token')?.trim();
    const token = bearer || queryToken;
    if (!token) return undefined;
    return this.coordinator.resolveCallerByToken(token);
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (url.pathname === '/internal/lease-check' && req.method === 'POST') {
      const caller = this.authenticate(req, url);
      if (!caller) {
        sendJson(res, 401, { allowed: false, reason: '缺少有效的 callerToken，拒绝写锁校验。' });
        return;
      }
      const body = await readJsonBody(req);
      const targetPath = typeof body.path === 'string' ? body.path : '';
      const nexus = this.coordinator.getNexus(caller.nexusId);
      if (!nexus) {
        sendJson(res, 404, { allowed: false, reason: `Nexus 不存在：${caller.nexusId}` });
        return;
      }
      const result = this.leaseManager.checkWriteAccess(
        nexus.id,
        nexus.cwd,
        caller.peerId,
        targetPath,
        true,
      );
      sendJson(res, 200, result);
      return;
    }

    const caller = this.authenticate(req, url);
    if (!caller) {
      sendJson(res, 401, { error: 'Unauthorized: invalid or missing callerToken' });
      return;
    }

    if (url.pathname === '/mcp/nexus/sse' && req.method === 'GET') {
      const clientId = randomUUID();
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      this.sseClients.set(clientId, { id: clientId, caller, res });
      const msgUrl = `/mcp/nexus/messages?sessionId=${encodeURIComponent(clientId)}&token=${encodeURIComponent(url.searchParams.get('token') ?? '')}`;
      res.write(`event: endpoint\ndata: ${msgUrl}\n\n`);
      req.on('close', () => {
        this.sseClients.delete(clientId);
      });
      return;
    }

    if (url.pathname === '/mcp/nexus/messages' && req.method === 'POST') {
      const sessionId = url.searchParams.get('sessionId') ?? '';
      const client = this.sseClients.get(sessionId);
      if (!client) {
        sendJson(res, 404, { error: 'SSE session not found' });
        return;
      }
      const rpcReq = await readJsonBody(req);
      const rpcRes = await this.dispatchJsonRpc(client.caller, rpcReq);
      if (rpcRes) {
        client.res.write(`event: message\ndata: ${JSON.stringify(rpcRes)}\n\n`);
      }
      sendJson(res, 202, { accepted: true });
      return;
    }

    if (url.pathname === '/mcp/nexus' && req.method === 'POST') {
      const rpcReq = await readJsonBody(req);
      const rpcRes = await this.dispatchJsonRpc(caller, rpcReq);
      if (!rpcRes) {
        res.writeHead(202).end();
        return;
      }
      sendJson(res, 200, rpcRes);
      return;
    }

    sendJson(res, 404, { error: 'Not Found' });
  }

  async dispatchJsonRpc(
    caller: CallerIdentity,
    msg: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null> {
    const id = msg.id;
    const method = typeof msg.method === 'string' ? msg.method : '';
    const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;

    if (method === 'notifications/initialized') {
      return null;
    }

    if (id === undefined || id === null) {
      return null;
    }

    try {
      switch (method) {
        case 'initialize':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'dsh-nexus', version: '0.1.0' },
            },
          };

        case 'ping':
          return { jsonrpc: '2.0', id, result: {} };

        case 'tools/list':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              tools: [...this.toolMap.values()].map((tool) => ({
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema,
              })),
            },
          };

        case 'tools/call': {
          const toolName = typeof params.name === 'string' ? params.name : '';
          const args = (params.arguments && typeof params.arguments === 'object'
            ? params.arguments
            : {}) as Record<string, unknown>;
          const tool = this.toolMap.get(toolName);
          if (!tool) {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [{ type: 'text', text: `未知的 nexus 工具：${toolName}` }],
              },
            };
          }
          try {
            const output = await tool.execute(caller, args);
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
                structuredContent: output,
              },
            };
          } catch (toolError) {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: toolError instanceof Error ? toolError.message : String(toolError),
                  },
                ],
              },
            };
          }
        }

        default:
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${method}` },
          };
      }
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > 1024 * 1024) {
      throw new Error('MCP 请求体超过 1MB 上限。');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}
