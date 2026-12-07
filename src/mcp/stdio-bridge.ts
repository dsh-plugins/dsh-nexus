#!/usr/bin/env node
/**
 * 极轻 stdio-to-HTTP MCP 桥接入口（供仅接受 stdio MCP 的工具链可选接入）。
 * 用法：node lib/mcp/stdio-bridge.js <mcpHttpUrl> [callerToken]
 */
import { createInterface } from 'node:readline';

const targetUrl = process.argv[2] || process.env.DSH_NEXUS_MCP_URL;
const bearerToken = process.argv[3] || process.env.DSH_NEXUS_CALLER_TOKEN;

if (!targetUrl) {
  console.error('缺少目标 MCP HTTP URL');
  process.exit(1);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const resp = await fetch(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {}),
      },
      body: trimmed,
    });
    if (resp.status === 202) return;
    const text = await resp.text();
    if (text.trim()) {
      process.stdout.write(`${text.trim()}\n`);
    }
  } catch (error) {
    console.error('[dsh-nexus][stdio-bridge] 请求转发失败:', error);
  }
});
