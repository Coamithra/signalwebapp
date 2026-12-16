// sendText's link preview, driven through the real INSTALL_SCRIPT against a
// fake Signal window: the preview image must reach enqueueMessageForSend
// written to disk, never as in-memory bytes. Signal's send job throws
// "Attachment must be present on disk" on an in-memory one and retries it for
// about a day, blocking every later message to that chat behind it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createDecipheriv } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { INSTALL_SCRIPT } from '../src/page-api.js';

const URL_ = 'https://youtu.be/abcdefghijk';

// A grabbed preview as Signal's composer slot holds it (probed shape).
function grabbedPreview(bytes) {
  return {
    url: URL_,
    title: 'A video',
    image: {
      pending: true, clientUuid: 'slot-uuid', data: bytes, size: bytes.byteLength,
      width: 480, height: 360, plaintextHash: 'x', contentType: 'image/jpeg', blurHash: 'LKO2?U%2Tw=w',
    },
  };
}

function signalWith(preview, userData) {
  const sent = [];
  const win = {
    reduxStore: {
      getState: () => ({ conversations: { conversationLookup: {} }, items: { linkPreviews: true }, linkPreviews: { linkPreview: preview } }),
      subscribe() {},
    },
    ConversationController: {
      getOurConversation: () => null,
      getAll: () => [],
      get: (id) => ({ id, enqueueMessageForSend: async (msg) => { sent.push(msg); } }),
    },
    SignalContext: { getPath: () => { if (!userData) throw new Error('no userData'); return userData; } },
  };
  new Function('window', `return ${INSTALL_SCRIPT}`)(win);
  return { win, sent };
}

test('sendText writes the preview image to disk before handing it to Signal', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sb-preview-'));
  try {
    const bytes = new Uint8Array(1500).map((_, i) => i % 251);
    const preview = grabbedPreview(bytes);
    const { win, sent } = signalWith(preview, dir);

    const r = await win.__sb.sendText('c1', `watch ${URL_}`, [], { linkPreview: true });
    assert.equal(r.ok, true);
    assert.equal(r.preview, true);
    const img = sent[0].preview[0].image;
    assert.equal(img.data, undefined, 'no in-memory bytes go to Signal');
    assert.equal(img.pending, false);
    assert.equal(img.version, 2);
    assert.equal(img.size, 1500);
    assert.deepEqual([img.contentType, img.width, img.height, img.blurHash], ['image/jpeg', 480, 360, 'LKO2?U%2Tw=w']);
    assert.notEqual(img.clientUuid, 'slot-uuid');
    assert.equal(sent[0].preview[0].title, 'A video');

    // The file decrypts, with its localKey, back to the original bytes.
    const file = await readFile(path.join(dir, 'attachments.noindex', img.path));
    const keys = Buffer.from(img.localKey, 'base64');
    const d = createDecipheriv('aes-256-cbc', keys.subarray(0, 32), file.subarray(0, 16));
    const plain = Buffer.concat([d.update(file.subarray(16, file.length - 32)), d.final()]);
    assert.deepEqual(new Uint8Array(plain.subarray(0, img.size)), bytes);

    assert.equal(preview.image.data, bytes, "the redux slot's preview is left as it was");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('sendText sends the card without its image when the image cannot be written', async () => {
  const { win, sent } = signalWith(grabbedPreview(new Uint8Array(100)), null);
  const r = await win.__sb.sendText('c1', `watch ${URL_}`, [], { linkPreview: true });
  assert.equal(r.ok, true);
  assert.equal(sent[0].preview[0].title, 'A video');
  assert.equal('image' in sent[0].preview[0], false);
});
