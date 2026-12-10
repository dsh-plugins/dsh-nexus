import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { toResolvedModelInfo } from '../src/providers/cli-llm-adapter.js';
import type { AttachmentStoreLike, ImageBlock, RequestMessage } from '../src/providers/dsh-llm-types.js';
import {
  buildMultimodalTurnInput,
  loadImageBlock,
  resolveImageBlocks,
} from '../src/providers/image-loader.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

test('loadImageBlock prefers AttachmentStore.readImageRequest, skips offloaded, and falls back to local file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-img-test-'));
  const localFile = join(dir, 'sample.png');
  await writeFile(localFile, TINY_PNG);

  try {
    let seenTarget: unknown;
    const store: AttachmentStoreLike = {
      async readImageRequest(ref, target) {
        seenTarget = target;
        assert.equal(ref.attachmentId, 'att_123');
        return {
          data: new Uint8Array([1, 2, 3, 4]),
          mediaType: 'image/webp',
        };
      },
    };

    const fromStore = await loadImageBlock(
      { type: 'image', attachment: { attachmentId: 'att_123', mediaType: 'image/png' } },
      { attachments: store },
    );
    assert.deepEqual(fromStore, {
      base64: Buffer.from([1, 2, 3, 4]).toString('base64'),
      mediaType: 'image/webp',
    });
    assert.ok(seenTarget && typeof seenTarget === 'object');

    // Offloaded image must NOT be loaded
    const offloaded = await loadImageBlock(
      { type: 'image', offloaded: true, attachment: { attachmentId: 'att_123', path: localFile } },
      { attachments: store },
    );
    assert.equal(offloaded, undefined);

    // Local file fallback when no AttachmentStore is provided
    const fromLocal = await loadImageBlock({
      type: 'image',
      attachment: { path: localFile },
    });
    assert.deepEqual(fromLocal, {
      base64: TINY_PNG.toString('base64'),
      mediaType: 'image/png',
    });

    const batch = await resolveImageBlocks(
      [
        { type: 'image', attachment: { path: localFile } },
        { type: 'image', offloaded: true, attachment: { path: localFile } },
      ],
    );
    assert.equal(batch.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('buildMultimodalTurnInput preserves exact text-image-text interleaving and pure-text compatibility', async () => {
  const store: AttachmentStoreLike = {
    async readImageRequest(ref) {
      if (ref.attachmentId === 'img_a') {
        return { data: new Uint8Array([10, 20]), mediaType: 'image/png' };
      }
      throw new Error('missing');
    },
  };

  // Pure text path stays identical
  const plain = await buildMultimodalTurnInput([{ role: 'user', content: 'Hello plain world' }]);
  assert.equal(plain.hasImages, false);
  assert.equal(plain.fallbackText, 'Hello plain world');
  assert.deepEqual(plain.parts, [{ type: 'text', text: 'Hello plain world' }]);

  // Interleaved text -> image -> text
  const interleavedMsg: RequestMessage = {
    role: 'user',
    content: [
      { type: 'text', text: 'Before image' },
      { type: 'image', attachment: { attachmentId: 'img_a', mediaType: 'image/png' } } as ImageBlock,
      { type: 'text', text: 'After image' },
    ],
  };
  const built = await buildMultimodalTurnInput([interleavedMsg], { attachments: store });
  assert.equal(built.hasImages, true);
  assert.deepEqual(built.parts, [
    { type: 'text', text: 'Before image' },
    { type: 'image', image: { base64: Buffer.from([10, 20]).toString('base64'), mediaType: 'image/png' } },
    { type: 'text', text: 'After image' },
  ]);
});

test('toResolvedModelInfo reflects probed image modality and default contextWindow', () => {
  const agyInfo = toResolvedModelInfo(
    'agy-cli',
    'gemini-4-neon',
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { supportsImageInput: true, defaultContextWindow: 1_048_576 },
  );
  assert.deepEqual(agyInfo.inputModalities, ['text', 'image']);
  assert.equal(agyInfo.context?.contextWindow, 1_048_576);

  const textOnly = toResolvedModelInfo(
    'codex-cli',
    'text-only-model',
    { id: 'text-only-model', name: 'Text Only', inputModalities: ['text'] },
    { supportsImageInput: true },
  );
  assert.deepEqual(textOnly.inputModalities, ['text']);
});
