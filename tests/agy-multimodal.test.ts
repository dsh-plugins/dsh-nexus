import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildAgyContentBlocks,
  DEFAULT_AGY_CONTEXT_WINDOW,
  probeAgyCli,
  runAgyStreamTurn,
} from '../src/providers/agy-driver.js';
import type { AttachmentStoreLike, ImageBlock, StreamChunk } from '../src/providers/dsh-llm-types.js';
import { StreamChunkChannel } from '../src/providers/stream-emitter.js';

async function createMockScript(dir: string, name: string, source: string): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, `#!/usr/bin/env node\n${source}`, 'utf8');
  chmodSync(path, 0o755);
  return path;
}

async function drainChannel(channel: StreamChunkChannel): Promise<StreamChunk[]> {
  const out: StreamChunk[] = [];
  for await (const chunk of channel) {
    out.push(chunk);
  }
  return out;
}

async function readEventLogs(logFile: string): Promise<Array<Record<string, unknown>>> {
  try {
    const raw = await readFile(logFile, 'utf8');
    return raw
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
}

function buildMockAgyMultimodalScript(logFile: string): string {
  return `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

if (process.argv.includes('--version')) {
  console.log('agy 2.0.0-mm');
  process.exit(0);
}

const logFile = ${JSON.stringify(logFile)};
const imageCapRaw = process.env.MOCK_IMAGE_CAP ?? 'true';
const usageSizeRaw = process.env.MOCK_USAGE_UPDATE_SIZE ?? '';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

function log(event) {
  appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...event }) + '\\n', 'utf8');
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', (line) => {
  if (!line.trim()) {
    return;
  }
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    const promptCapabilities = imageCapRaw === 'omit' ? {} : { image: imageCapRaw === 'true' };
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { promptCapabilities },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    const sessionId = 'acp_mm_' + process.pid;
    if (usageSizeRaw) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: 1200,
            size: Number(usageSizeRaw),
          },
        },
      });
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId,
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: 'gemini-3-pro',
            options: [
              { value: 'gemini-3-pro', name: 'Gemini 3 Pro' },
              { value: 'gemini-3-flash', name: 'Gemini 3 Flash' },
            ],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === 'session/prompt') {
    log({ event: 'session/prompt', prompt: msg.params?.prompt ?? [] });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { text: 'ok-mm' },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn' },
    });
  }
});
`;
}

test('buildAgyContentBlocks preserves text-image-text order', () => {
  const blocks = buildAgyContentBlocks([
    { type: 'text', text: 'before' },
    { type: 'image', image: { base64: 'AAAA', mediaType: 'image/png' } },
    { type: 'text', text: 'after' },
  ]);
  assert.deepEqual(blocks, [
    { type: 'text', text: 'before' },
    { type: 'image', data: 'AAAA', mimeType: 'image/png' },
    { type: 'text', text: 'after' },
  ]);
});

test('probeAgyCli parses promptCapabilities.image (true/false/omitted) and usage_update.size with 1M default fallback', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-agy-mm-probe-'));
  const logFile = join(dir, 'events.jsonl');
  try {
    const mockAgy = await createMockScript(dir, 'mock-agy.mjs', buildMockAgyMultimodalScript(logFile));

    const probeWithUsage = await probeAgyCli(
      mockAgy,
      JSON.stringify({ MOCK_IMAGE_CAP: 'true', MOCK_USAGE_UPDATE_SIZE: '2097152' }),
    );
    assert.equal(probeWithUsage.installed, true);
    assert.equal(probeWithUsage.supportsImageInput, true);
    assert.equal(probeWithUsage.defaultContextWindow, 2_097_152);
    assert.ok(probeWithUsage.models.length >= 2);

    const probeFalse = await probeAgyCli(mockAgy, JSON.stringify({ MOCK_IMAGE_CAP: 'false' }));
    assert.equal(probeFalse.installed, true);
    assert.equal(probeFalse.supportsImageInput, false);
    assert.equal(probeFalse.defaultContextWindow, DEFAULT_AGY_CONTEXT_WINDOW);

    const probeOmitted = await probeAgyCli(mockAgy, JSON.stringify({ MOCK_IMAGE_CAP: 'omit' }));
    assert.equal(probeOmitted.installed, true);
    assert.equal(probeOmitted.supportsImageInput, false);
    assert.equal(probeOmitted.defaultContextWindow, 1_048_576);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runAgyStreamTurn preserves text-image-text order via AttachmentStore and falls back on offloaded images', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-agy-mm-order-'));
  const logFile = join(dir, 'events.jsonl');
  try {
    const mockAgy = await createMockScript(dir, 'mock-agy.mjs', buildMockAgyMultimodalScript(logFile));
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    let readCalls = 0;
    const attachments: AttachmentStoreLike = {
      async readImageRequest(ref) {
        readCalls += 1;
        return { ref, data: pngBytes, mediaType: 'image/png' };
      },
    };

    const imgBlock: ImageBlock = {
      type: 'image',
      attachment: {
        id: 'att_1',
        name: 'shot.png',
        mediaType: 'image/png',
        bytes: pngBytes.byteLength,
      },
    };

    const ch1 = new StreamChunkChannel();
    await runAgyStreamTurn(
      {
        provider: 'agy-cli',
        model: 'gemini-3-pro',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'first' },
              imgBlock,
              { type: 'text', text: 'second' },
            ],
          },
        ],
      },
      mockAgy,
      '',
      10_000,
      ch1,
      { attachments },
    );
    const out1 = await drainChannel(ch1);
    assert.equal(out1.at(-1)?.type, 'finish');
    assert.equal(readCalls, 1);

    const offloadedBlock: ImageBlock = {
      type: 'image',
      offloaded: true,
      attachment: {
        id: 'att_off',
        name: 'old.png',
        mediaType: 'image/png',
        bytes: 123,
        path: '/tmp/old.png',
      },
    };
    const ch2 = new StreamChunkChannel();
    await runAgyStreamTurn(
      {
        provider: 'agy-cli',
        model: 'gemini-3-pro',
        messages: [{ role: 'user', content: [offloadedBlock] }],
      },
      mockAgy,
      '',
      10_000,
      ch2,
      { attachments },
    );
    await drainChannel(ch2);
    assert.equal(readCalls, 1);

    const logs = await readEventLogs(logFile);
    assert.equal(logs.length, 2);
    const prompt1 = logs[0]!.prompt as Array<Record<string, unknown>>;
    assert.equal(prompt1[0]?.type, 'text');
    assert.match(String(prompt1[0]?.text), /first/);
    assert.equal(prompt1[1]?.type, 'image');
    assert.equal(prompt1[1]?.mimeType, 'image/png');
    assert.equal(prompt1[1]?.data, pngBytes.toString('base64'));
    assert.equal(prompt1[2]?.type, 'text');
    assert.match(String(prompt1[2]?.text), /second/);

    const prompt2 = logs[1]!.prompt as Array<Record<string, unknown>>;
    assert.equal(prompt2.some((b) => b.type === 'image'), false);
    assert.match(String(prompt2[0]?.text), /old\.png/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
