// Кладёт веб-клиент внутрь Android-проекта по тем же путям, что отдаёт сервер.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STATIC, transform } from '../server/static-map.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'android/app/src/main/assets/www');
fs.rmSync(OUT, { recursive: true, force: true });
let n = 0;
for (const [url, rel] of Object.entries(STATIC)) {
  const dest = path.join(OUT, url === '/' ? 'index.html' : url.slice(1));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, transform(url, fs.readFileSync(path.join(ROOT, rel))));
  n++;
}
console.log(`Веб-клиент: ${n} файлов -> ${path.relative(ROOT, OUT)}`);
