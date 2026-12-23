import test from 'node:test';
import assert from 'node:assert/strict';

import { extractEmbeddedCover, sniffImageType } from '../js/mp3.js';

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4]);

function syncsafe(n) {
  return [(n >>> 21) & 0x7f, (n >>> 14) & 0x7f, (n >>> 7) & 0x7f, n & 0x7f];
}
function ascii(text) { return [...text].map(ch => ch.charCodeAt(0)); }
function u16le(text) { const out = []; for (const ch of text) { const c = ch.charCodeAt(0); out.push(c & 0xff, c >>> 8); } return out; }

function textFrame(id, major, text) {
  const data = [0, ...ascii(text)]; // latin1 payload
  return buildFrame(id, major, data);
}

function picFrame(major, { mime = 'image/jpeg', format = 'JPG', data = JPEG, encoding = 0, description = 'cover', pictureType = 3 } = {}) {
  const payload = [encoding];
  if (major === 2) payload.push(...ascii(format));
  else payload.push(...ascii(mime), 0);
  payload.push(pictureType);
  if (encoding === 1) payload.push(...u16le(description), 0, 0);
  else if (encoding === 2) { for (const ch of description) { const c = ch.charCodeAt(0); payload.push(c >>> 8, c & 0xff); } payload.push(0, 0); }
  else payload.push(...ascii(description), 0);
  payload.push(...data);
  return buildFrame(major === 2 ? 'PIC' : 'APIC', major, payload);
}

function buildFrame(id, major, data) {
  if (major === 2) return [...ascii(id), (data.length >>> 16) & 0xff, (data.length >>> 8) & 0xff, data.length & 0xff, ...data];
  const size = major === 4 ? syncsafe(data.length) : [(data.length >>> 24) & 0xff, (data.length >>> 16) & 0xff, (data.length >>> 8) & 0xff, data.length & 0xff];
  return [...ascii(id), ...size, 0, 0, ...data];
}

function id3Tag(major, frames, { padding = 16, flags = 0 } = {}) {
  const body = [...frames.flat(), ...new Array(padding).fill(0)];
  const header = [...ascii('ID3'), major, 0, flags, ...syncsafe(body.length)];
  // A little MP3 junk after the tag to make sure reads stay inside the tag.
  return new Uint8Array([...header, ...body, 0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4]);
}

test('extractEmbeddedCover reads ID3v2.3 APIC front cover (JPEG)', () => {
  const bytes = id3Tag(3, [textFrame('TIT2', 3, 'Song'), picFrame(3, { data: JPEG, mime: 'image/jpeg', description: 'Album cover' })]);
  const cover = extractEmbeddedCover(bytes);
  assert.ok(cover);
  assert.equal(cover.mime, 'image/jpeg');
  assert.equal(cover.ext, 'jpg');
  assert.equal(cover.pictureType, 3);
  assert.deepEqual([...cover.bytes], [...JPEG]);
  // The returned cover is a detached copy, not a view into the whole MP3.
  assert.equal(cover.bytes.buffer.byteLength, JPEG.length);
});

test('extractEmbeddedCover supports ID3v2.4 PNG with UTF-16 description and skips non-front pictures', () => {
  const bytes = id3Tag(4, [
    textFrame('TIT2', 4, 'Song'),
    picFrame(4, { data: JPEG, mime: 'image/jpeg', pictureType: 0, encoding: 1, description: 'Icon' }),
    picFrame(4, { data: PNG, mime: 'image/png', pictureType: 3, encoding: 1, description: 'Front' })
  ]);
  const cover = extractEmbeddedCover(bytes);
  assert.ok(cover);
  assert.equal(cover.mime, 'image/png');
  assert.equal(cover.ext, 'png');
  assert.equal(cover.pictureType, 3);
  assert.deepEqual([...cover.bytes], [...PNG]);
});

test('extractEmbeddedCover supports ID3v2.2 PIC and falls back to the first picture when no front cover exists', () => {
  const v22 = id3Tag(2, [picFrame(2, { data: JPEG, format: 'JPG', mime: '', pictureType: 3 })]);
  const cover22 = extractEmbeddedCover(v22);
  assert.ok(cover22);
  assert.equal(cover22.ext, 'jpg');
  assert.deepEqual([...cover22.bytes], [...JPEG]);

  const noFront = id3Tag(3, [picFrame(3, { data: PNG, mime: 'image/png', pictureType: 4 })]);
  const fallback = extractEmbeddedCover(noFront);
  assert.ok(fallback);
  assert.equal(fallback.pictureType, 4);
  assert.equal(fallback.mime, 'image/png');
});

test('extractEmbeddedCover returns null for non-MP3, missing pictures and corrupted frames', () => {
  assert.equal(extractEmbeddedCover(new Uint8Array(0)), null);
  assert.equal(extractEmbeddedCover(new Uint8Array([0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4, 5, 6])), null);
  assert.equal(extractEmbeddedCover(id3Tag(3, [textFrame('TIT2', 3, 'No picture')])), null);
  assert.equal(extractEmbeddedCover(id3Tag(3, [picFrame(3, { data: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]) })])), null);
  assert.equal(extractEmbeddedCover(id3Tag(5, [picFrame(3, { data: JPEG })])), null); // unknown ID3 version
  assert.equal(extractEmbeddedCover(id3Tag(3, [picFrame(3, { data: JPEG, encoding: 0, description: 'unterminated' })]).slice(0, 40)), null);
  assert.equal(extractEmbeddedCover(null), null);
});

test('sniffImageType recognizes common cover formats', () => {
  assert.deepEqual(sniffImageType(JPEG), { mime: 'image/jpeg', ext: 'jpg' });
  assert.deepEqual(sniffImageType(PNG), { mime: 'image/png', ext: 'png' });
  assert.deepEqual(sniffImageType(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0])), { mime: 'image/gif', ext: 'gif' });
  assert.equal(sniffImageType(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])), null);
});
