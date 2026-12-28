import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeSunoClipId,
  isProtectedSunoAudioUrl,
  isKnownAudioFormat,
  decryptSunoBytes,
  bytesToDataUrl,
} from '../shared/suno-decrypt.js';

const CLIP_ID = 'ca64bb85-1111-2222-3333-444455556666';

function toBase64(bytes) {
  return Buffer.from(bytes).toString('base64');
}

async function buildRights(glt, contentKey, contentIv) {
  const userKey = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(glt));
  const wrappingKey = await crypto.subtle.importKey('raw', userKey, { name: 'AES-GCM' }, false, ['encrypt']);
  const aad = new TextEncoder().encode(CLIP_ID);

  const seal = async (bytes) => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad },
      wrappingKey,
      bytes
    );
    const joined = new Uint8Array(12 + sealed.byteLength);
    joined.set(iv, 0);
    joined.set(new Uint8Array(sealed), 12);
    return toBase64(joined);
  };

  return {
    glt,
    key: await seal(contentKey),
    iv: await seal(contentIv),
  };
}

function makeFakeM4a(payloadLength = 512) {
  const bytes = new Uint8Array(16 + payloadLength);
  bytes.set([0x00, 0x00, 0x00, 0x18], 0);
  bytes.set(new TextEncoder().encode('ftyp'), 4);
  bytes.set(new TextEncoder().encode('M4A '), 8);
  for (let i = 16; i < bytes.length; i++) bytes[i] = (i * 37) & 0xff;
  return bytes;
}

async function encryptLikeSuno(plainBytes, contentKey, contentIv) {
  const key = await crypto.subtle.importKey('raw', contentKey, { name: 'AES-CTR' }, false, ['encrypt']);
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-CTR', counter: contentIv, length: 128 },
    key,
    plainBytes
  );
  return new Uint8Array(encrypted);
}

test('normalizeSunoClipId and protected URL detection', () => {
  assert.equal(normalizeSunoClipId(`https://suno.com/song/${CLIP_ID.toUpperCase()}`), CLIP_ID);
  assert.equal(normalizeSunoClipId('nada aqui'), '');
  assert.equal(normalizeSunoClipId(null), '');

  assert.equal(isProtectedSunoAudioUrl(`https://studio-api.prod.suno.com/api/forbidden`), true);
  assert.equal(isProtectedSunoAudioUrl(`https://evilsuno.com/api/forbidden`), false);
  assert.equal(isProtectedSunoAudioUrl(`https://d2lwuy8qc234o3.cloudfront.net/1/clip/${CLIP_ID}.m4a`), true);
  assert.equal(isProtectedSunoAudioUrl(`https://cdn1.suno.ai/${CLIP_ID}.mp3`), true);
  assert.equal(isProtectedSunoAudioUrl(`https://cdn-o.suno.com/${CLIP_ID}.m4a`), true);
  assert.equal(isProtectedSunoAudioUrl(`https://cdn-o.suno.ai/${CLIP_ID}.m4a`), true);
  assert.equal(isProtectedSunoAudioUrl('https://example.com/track.mp3'), false);
  assert.equal(isProtectedSunoAudioUrl('blob:https://suno.com/abc'), false);
});

test('isKnownAudioFormat accepts real containers only', () => {
  assert.equal(isKnownAudioFormat(makeFakeM4a(32)), true);
  assert.equal(isKnownAudioFormat(new Uint8Array([0x49, 0x44, 0x33, 0x04])), true);
  assert.equal(isKnownAudioFormat(new Uint8Array([0xff, 0xfb, 0x90, 0x64])), true);
  assert.equal(isKnownAudioFormat(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])), false);
  assert.equal(isKnownAudioFormat(new Uint8Array(2)), false);
});

test('decryptSunoBytes reverses the mango (AES-GCM wrapped key + AES-CTR payload) scheme', async () => {
  const glt = 'guest-token-de-teste';
  const contentKey = crypto.getRandomValues(new Uint8Array(32));
  const contentIv = crypto.getRandomValues(new Uint8Array(16));
  const rights = await buildRights(glt, contentKey, contentIv);

  const plain = makeFakeM4a(1024);
  const encrypted = await encryptLikeSuno(plain, contentKey, contentIv);
  assert.equal(isKnownAudioFormat(encrypted), false);

  const decrypted = await decryptSunoBytes(encrypted, CLIP_ID, rights);
  assert.deepEqual(Buffer.from(decrypted), Buffer.from(plain));
  assert.equal(isKnownAudioFormat(decrypted), true);
});

test('decryptSunoBytes fails with a mismatched clip id (additional data)', async () => {
  const contentKey = crypto.getRandomValues(new Uint8Array(32));
  const contentIv = crypto.getRandomValues(new Uint8Array(16));
  const rights = await buildRights('glt', contentKey, contentIv);
  const plain = makeFakeM4a(64);
  const encrypted = await encryptLikeSuno(plain, contentKey, contentIv);

  await assert.rejects(() => decryptSunoBytes(encrypted, 'outro-clip-id', rights));
});

test('bytesToDataUrl serializes with the requested mime type', () => {
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const dataUrl = bytesToDataUrl(bytes, 'audio/mp4');
  assert.ok(dataUrl.startsWith('data:audio/mp4;base64,'));
  assert.deepEqual(Buffer.from(dataUrl.split(',')[1], 'base64'), Buffer.from(bytes));
});

test('Phase 3: isKnownAudioFormat rejects random 0xFFE0 ciphertext and validates 2-frame MP3', () => {
  // Random encrypted blob accidentally starting with 0xFF 0xFB (1 in 2048 false positive previously)
  const fakeCipher = new Uint8Array(1024).fill(0x5a);
  fakeCipher[0] = 0xff;
  fakeCipher[1] = 0xfb;
  fakeCipher[2] = 0x90;
  fakeCipher[3] = 0x00;
  assert.equal(isKnownAudioFormat(fakeCipher, 'mp3'), false);
  assert.equal(isKnownAudioFormat(fakeCipher, 'm4a'), false);

  // Genuine 2-frame MPEG1 Layer III 128kbps 44100Hz (frameLen = 417 bytes)
  const validMp3 = new Uint8Array(417 * 2);
  validMp3[0] = 0xff; validMp3[1] = 0xfb; validMp3[2] = 0x90; validMp3[3] = 0x00;
  validMp3[417] = 0xff; validMp3[418] = 0xfb; validMp3[419] = 0x90; validMp3[420] = 0x00;
  assert.equal(isKnownAudioFormat(validMp3, 'mp3'), true);
  // Still rejected when file hint explicitly demands M4A container
  assert.equal(isKnownAudioFormat(validMp3, 'm4a'), false);
});
