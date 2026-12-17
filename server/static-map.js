// Какие файлы отдаёт сервер и как. Эту же карту использует сборка Android-приложения (scripts/build-web.mjs),
// чтобы внутри приложения пути и содержимое были теми же, что на сервере.
export const STATIC = {
  '/': 'public/index.html', '/app.js': 'public/app.js', '/vault.js': 'public/vault.js', '/style.css': 'public/style.css',
  '/favicon.svg': 'public/favicon.svg', '/manifest.webmanifest': 'public/manifest.webmanifest', '/shared/qr.js': 'shared/qr.js',
  '/vendor/qrcode.mjs': 'node_modules/qrcode-generator/dist/qrcode.mjs', '/vendor/jsqr.js': 'node_modules/jsqr/dist/jsQR.js',
  '/shared/core.js': 'shared/core.js', '/shared/client.js': 'shared/client.js',
  '/vendor/libsodium-sumo.mjs': 'node_modules/libsodium-sumo/dist/modules-sumo-esm/libsodium-sumo.mjs',
  '/vendor/libsodium-wrappers.mjs': 'node_modules/libsodium-wrappers-sumo/dist/modules-sumo-esm/libsodium-wrappers.mjs',
};
// Библиотека libsodium импортирует «libsodium-sumo» по голому имени, браузеру нужен путь.
export function transform(urlPath, buf) {
  if (urlPath === '/vendor/libsodium-wrappers.mjs') return Buffer.from(buf.toString().replace('from"libsodium-sumo"', 'from"/vendor/libsodium-sumo.mjs"'));
  return buf;
}
