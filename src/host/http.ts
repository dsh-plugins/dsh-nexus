import type { IncomingMessage, ServerResponse } from 'node:http';
import type { HostAPI } from '@dsh-plugin/dsh-loader';
import type { NexusCoordinator } from '../core/coordinator.js';
import { NEXUS_API_PREFIX, type HarnessId, type PeerLifecycle } from '../protocol/types.js';

const VALID_HARNESS_IDS = new Set<string>(['dsh-native', 'codex', 'agy-acp', 'claude-code']);

interface DshWebPeerScope {
  principal?: { kind?: string };
  signal?: AbortSignal;
}

/**
 * 注册同源浏览器鉴权的 `/_dsh/dsh-nexus` HTTP + SSE 接口。
 * 供前端侧栏面板、拓扑图、共享黑板、文件锁管理与全局待审批横幅调用。
 */
export function registerNexusHttp(
  loader: HostAPI,
  coordinator: NexusCoordinator,
  log: { error(msg: string, err?: unknown): void },
): () => void {
  const sseClients = new Set<ServerResponse>();
  const unsubscribe = coordinator.subscribe((nexusId, reason) => {
    const payload = `event: update\ndata: ${JSON.stringify({ nexusId, reason, ts: Date.now() })}\n\n`;
    for (const res of sseClients) {
      if (!res.destroyed && !res.writableEnded) {
        res.write(payload);
      }
    }
  });

  const unregister = loader.web.register(
    NEXUS_API_PREFIX,
    (req: IncomingMessage, res: ServerResponse, peer?: DshWebPeerScope) => {
      void (async () => {
        if (peer !== undefined) {
          if (!peer.signal || !peer.principal) {
            reply(res, 503, { error: '宿主会话鉴权上下文缺失。' });
            return;
          }
          if (peer.signal.aborted) {
            reply(res, 401, { error: '宿主会话鉴权已失效。' });
            return;
          }
          if (peer.principal.kind !== 'owner') {
            reply(res, 403, { error: '仅允许本机属主访问 dsh-nexus 接口。' });
            return;
          }
        } else {
          const connection = loader.services.get('connection') as
            | {
                authorizeIndex?(req: IncomingMessage, res: ServerResponse): boolean;
                admit?(req: IncomingMessage):
                  | { rejection: number }
                  | { peer?: DshWebPeerScope };
              }
            | undefined;
          if (!connection) {
            reply(res, 503, { error: '宿主 connection 鉴权服务未就绪，拒绝访问。' });
            return;
          }
          if (typeof connection.authorizeIndex === 'function') {
            if (!connection.authorizeIndex(req, res)) {
              return;
            }
          } else if (typeof connection.admit === 'function') {
            const admission = connection.admit(req);
            if ('rejection' in admission) {
              reply(res, admission.rejection, { error: '未通过宿主会话鉴权。' });
              return;
            }
            const admittedPeer = admission.peer;
            if (!admittedPeer?.signal || !admittedPeer.principal) {
              reply(res, 503, { error: '宿主会话鉴权上下文缺失。' });
              return;
            }
            if (admittedPeer.signal.aborted) {
              reply(res, 401, { error: '宿主会话鉴权已失效。' });
              return;
            }
            if (admittedPeer.principal.kind !== 'owner') {
              reply(res, 403, { error: '仅允许本机属主访问 dsh-nexus 接口。' });
              return;
            }
          } else {
            reply(res, 503, { error: '宿主 connection 鉴权接口不可用，拒绝访问。' });
            return;
          }
        }

        const origin = req.headers.origin;
        let sameOrigin = true;
        if (origin) {
          try {
            sameOrigin = new URL(origin).host === req.headers.host;
          } catch {
            sameOrigin = false;
          }
        }
        if (req.headers['sec-fetch-site'] === 'cross-site' || !sameOrigin) {
          reply(res, 403, { error: '拒绝跨站访问 dsh-nexus 接口。' });
          return;
        }

        const url = new URL(req.url ?? '/', 'http://localhost');
        const parts = url.pathname.slice(NEXUS_API_PREFIX.length).split('/').filter(Boolean);

        // GET /_dsh/dsh-nexus/events (SSE 实时推送)
        if (req.method === 'GET' && parts[0] === 'events') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
          });
          res.write(`event: ready\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);
          sseClients.add(res);
          req.on('close', () => {
            sseClients.delete(res);
          });
          return;
        }

        // GET /_dsh/dsh-nexus/harnesses
        if (req.method === 'GET' && parts[0] === 'harnesses' && parts.length === 1) {
          const harnesses = await coordinator.probeAllHarnesses();
          reply(res, 200, { harnesses });
          return;
        }

        // GET /_dsh/dsh-nexus/harnesses/:harness/models
        if (req.method === 'GET' && parts[0] === 'harnesses' && parts[1] && parts[2] === 'models' && parts.length === 3) {
          const harnessRaw = parts[1];
          if (!VALID_HARNESS_IDS.has(harnessRaw)) {
            reply(res, 400, { error: `不支持的 Harness 类型：${harnessRaw}` });
            return;
          }
          const refreshParam = url.searchParams.get('refresh');
          const forceRefresh = refreshParam === '1' || refreshParam === 'true';
          const catalog = await coordinator.listHarnessModels(harnessRaw as HarnessId, { forceRefresh });
          reply(res, 200, catalog);
          return;
        }

        // GET /_dsh/dsh-nexus/approvals
        if (req.method === 'GET' && parts[0] === 'approvals') {
          const nexusId = url.searchParams.get('nexusId') ?? undefined;
          reply(res, 200, { approvals: coordinator.listPendingApprovals(nexusId) });
          return;
        }

        // POST /_dsh/dsh-nexus/approvals/:id/resolve
        if (req.method === 'POST' && parts[0] === 'approvals' && parts[2] === 'resolve') {
          const body = await readJson(req);
          const outcome = body.outcome === 'allowed-once' ? 'allowed-once' : 'rejected';
          const resolved = await coordinator.resolvePendingApproval(parts[1], outcome);
          reply(res, resolved ? 200 : 404, { ok: resolved });
          return;
        }

        // GET /_dsh/dsh-nexus/by-session/:sessionId
        if (req.method === 'GET' && parts[0] === 'by-session' && parts[1]) {
          const found = coordinator.findPeerBySessionId(parts[1]);
          if (!found) {
            reply(res, 200, { nexus: null, peer: null });
            return;
          }
          reply(res, 200, {
            snapshot: coordinator.getTopologySnapshot(found.nexus.id),
            peer: found.peer,
          });
          return;
        }

        // GET /_dsh/dsh-nexus/nexuses
        if (req.method === 'GET' && parts[0] === 'nexuses' && parts.length === 1) {
          const nexuses = coordinator.listNexuses();
          reply(res, 200, {
            nexuses,
            pendingApprovals: coordinator.listPendingApprovals(),
          });
          return;
        }

        // POST /_dsh/dsh-nexus/nexuses
        if (req.method === 'POST' && parts[0] === 'nexuses' && parts.length === 1) {
          const body = await readJson(req);
          const name = typeof body.name === 'string' ? body.name : 'Nexus Mesh';
          const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd : process.cwd();
          const initialPeer =
            body.initialPeer && typeof body.initialPeer === 'object'
              ? (body.initialPeer as {
                  alias: string;
                  harness: HarnessId;
                  role: string;
                  model?: string;
                  reasoningEffort?: string;
                  prompt?: string;
                })
              : undefined;
          const created = await coordinator.createNexus({ name, cwd, initialPeer });
          reply(res, 201, created);
          return;
        }

        // GET /_dsh/dsh-nexus/nexuses/:nexusId
        if (req.method === 'GET' && parts[0] === 'nexuses' && parts[1] && parts.length === 2) {
          const snapshot = coordinator.getTopologySnapshot(parts[1]);
          reply(res, 200, snapshot);
          return;
        }

        // POST /_dsh/dsh-nexus/nexuses/:nexusId/peers
        if (req.method === 'POST' && parts[0] === 'nexuses' && parts[1] && parts[2] === 'peers') {
          const body = await readJson(req);
          const peer = await coordinator.spawnPeer(undefined, parts[1], {
            alias: String(body.alias ?? ''),
            harness: String(body.harness ?? 'dsh-native') as HarnessId,
            role: String(body.role ?? 'general-peer'),
            model: typeof body.model === 'string' && body.model ? body.model : undefined,
            reasoningEffort:
              typeof body.reasoningEffort === 'string' && body.reasoningEffort
                ? body.reasoningEffort
                : undefined,
            prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
          });
          reply(res, 201, { peer });
          return;
        }

        // POST /_dsh/dsh-nexus/nexuses/:nexusId/fork
        if (req.method === 'POST' && parts[0] === 'nexuses' && parts[1] && parts[2] === 'fork') {
          const body = await readJson(req);
          const resFork = await coordinator.forkPeer(undefined, parts[1], {
            fromPeer: typeof body.fromPeer === 'string' ? body.fromPeer : undefined,
            alias: String(body.alias ?? ''),
            harness: typeof body.harness === 'string' && body.harness ? (body.harness as HarnessId) : undefined,
            model: typeof body.model === 'string' && body.model ? body.model : undefined,
            reasoningEffort:
              typeof body.reasoningEffort === 'string' && body.reasoningEffort
                ? body.reasoningEffort
                : undefined,
            role: typeof body.role === 'string' ? body.role : undefined,
            prompt: String(body.prompt ?? '继续协助完成当前任务。'),
            lifecycle: (body.lifecycle === 'one-shot' ? 'one-shot' : 'peer') as PeerLifecycle,
          });
          reply(res, 201, resFork);
          return;
        }

        // POST /_dsh/dsh-nexus/nexuses/:nexusId/peers/:peerId/control
        if (
          req.method === 'POST'
          && parts[0] === 'nexuses'
          && parts[1]
          && parts[2] === 'peers'
          && parts[3]
          && parts[4] === 'control'
        ) {
          const body = await readJson(req);
          if (body.action !== 'cancel' && body.action !== 'close') {
            reply(res, 400, { error: `不支持的节点控制动作：${String(body.action)}` });
            return;
          }
          const out = await coordinator.controlPeer(undefined, parts[1], {
            peerId: parts[3],
            action: body.action,
            reason: typeof body.reason === 'string' ? body.reason : undefined,
          });
          reply(res, 200, out);
          return;
        }

        // POST /_dsh/dsh-nexus/nexuses/:nexusId/leases/:leaseId/release
        if (
          req.method === 'POST'
          && parts[0] === 'nexuses'
          && parts[1]
          && parts[2] === 'leases'
          && parts[3]
          && parts[4] === 'release'
        ) {
          const released = coordinator.forceReleaseLease(parts[1], parts[3]);
          reply(res, released ? 200 : 404, { released });
          return;
        }

        reply(res, 404, { error: 'dsh-nexus 接口路径不存在。' });
      })().catch((error) => {
        log.error('HTTP 接口异常', error);
        if (!res.destroyed && !res.writableEnded) {
          reply(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      });
    },
  );

  return () => {
    unsubscribe();
    unregister();
    for (const res of sseClients) {
      res.end();
    }
    sseClients.clear();
  };
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > 512 * 1024) throw new Error('请求体超过 512KB 上限。');
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

function reply(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(payload));
}
