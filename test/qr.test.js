import test from 'node:test';
import assert from 'node:assert/strict';
import qrcode from 'qrcode-generator';
import jsQR from 'jsqr';
import _sodium from 'libsodium-wrappers-sumo';
import { qrModules } from '../shared/qr.js';
import { createCore } from '../shared/core.js';

await _sodium.ready;
const c = createCore(_sodium);

// Рисуем QR как на экране (тихая зона 4 модуля) и читаем независимым декодером.
function decode(text, scale = 6) {
  const { size, rows } = qrModules(qrcode, text);
  const quiet = 4, dim = (size + quiet * 2) * scale;
  const px = new Uint8ClampedArray(dim * dim * 4).fill(255);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    if (!rows[y][x]) continue;
    for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
      const i = (((y + quiet) * scale + dy) * dim + (x + quiet) * scale + dx) * 4;
      px[i] = px[i + 1] = px[i + 2] = 0;
    }
  }
  return { size, result: jsQR(px, dim, dim) };
}

test('QR приглашения читается независимым декодером и остаётся небольшим', () => {
  const ik = c.genIdentity();
  const link = `https://seed.example.org/#join=${c.encodeToken(c.genIdentity().pk, ik.sk)}`;
  const { size, result } = decode(link);
  assert.equal(result?.data, link);
  assert.ok(size <= 57, `слишком плотный QR: ${size} модулей`); // до версии 10 — уверенно считывается с экрана
});

test('QR читается и при локальной ссылке с портом', () => {
  const link = `http://192.168.1.20:8787/#join=${c.encodeToken(c.genIdentity().pk, c.genIdentity().sk)}`;
  assert.equal(decode(link, 5).result?.data, link);
});
