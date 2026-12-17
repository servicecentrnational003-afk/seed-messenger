import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import _sodium from 'libsodium-wrappers-sumo';
import { SeedClient } from '../shared/client.js';
import { createCore } from '../shared/core.js';

await _sodium.ready;
const c = createCore(_sodium);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-test-'));
const PORT = 18000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${PORT}`;
const CODE = 'test-code-123';
let proc;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) {
  const t = Date.now();
  while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await sleep(25); }
  throw new Error('таймаут ожидания');
}
const mk = async (state) => { const cl = new SeedClient(_sodium, state); await cl.connect(); return cl; };
async function joinVia(inviter, alias) {
  const token = await inviter.createInvite();
  const st = await SeedClient.join(_sodium, base, token, alias);
  return { token, cl: await mk(st) };
}
const texts = (cl, pk) => cl.chat(pk).filter((m) => m.t === 'text').map((m) => m.text);

before(async () => {
  proc = spawn(process.execPath, [path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../server/server.js')], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dir, BOOTSTRAP_CODE: CODE, INVITE_LIMIT: '3' }, stdio: 'pipe',
  });
  await until(async () => { try { return (await fetch(base + '/api/state')).ok; } catch { return false; } });
});
after(() => { proc.kill(); });

let root, alice, bob, carol;

test('корень: неверный код отвергается, верный создаёт дерево, второй корень невозможен', async () => {
  await assert.rejects(SeedClient.createRoot(_sodium, base, 'Отец', 'wrong'), /код/i);
  root = await mk(await SeedClient.createRoot(_sodium, base, 'Отец', CODE));
  assert.equal(root.isRoot(), true);
  await assert.rejects(SeedClient.createRoot(_sodium, base, 'Другой', CODE), /уже создан|занято|код/i);
});

test('приглашение: вход по токену, токен одноразовый, имя уникально', async () => {
  const j = await joinVia(root, 'Алиса');
  alice = j.cl;
  await assert.rejects(SeedClient.join(_sodium, base, j.token, 'Мошенник'), /недействительно|использовано/);
  const t2 = await root.createInvite();
  await assert.rejects(SeedClient.join(_sodium, base, t2, 'алиса'), /занято/);
  assert.equal(root.contacts().length, 1);
});

test('глубина 2: Боб приглашён Алисой, цепочка идёт до корня', async () => {
  bob = (await joinVia(alice, 'Боб')).cl;
  await until(() => root.contacts().length === 2);
  const msgDone = bob.sendText(root.s.id.pk, 'привет, отец');
  await msgDone;
  await until(() => texts(root, bob.s.id.pk).length === 1);
  assert.deepEqual(root.s.peers[bob.s.id.pk].path, ['Отец', 'Алиса', 'Боб']);
});

test('диалог в обе стороны + повторные ratchet-шаги', async () => {
  const B = bob.s.id.pk, R = root.s.id.pk;
  await root.sendText(B, 'слышу тебя');
  await until(() => texts(bob, R).includes('слышу тебя'));
  for (let i = 0; i < 5; i++) { await bob.sendText(R, 'b' + i); await root.sendText(B, 'r' + i); }
  await until(() => texts(root, B).includes('b4') && texts(bob, R).includes('r4'));
  const incoming = root.chat(B).filter((m) => m.dir === 'in').map((m) => m.text);
  assert.deepEqual(incoming, ['привет, отец', ...[0, 1, 2, 3, 4].map((i) => 'b' + i)]);
  const bobIncoming = bob.chat(R).filter((m) => m.dir === 'in').map((m) => m.text);
  assert.deepEqual(bobIncoming, ['слышу тебя', ...[0, 1, 2, 3, 4].map((i) => 'r' + i)]);
});

test('фото: шифруется, доходит, блоб удаляется с сервера после получения', async () => {
  const photo = _sodium.randombytes_buf(70_000);
  await bob.sendPhoto(root.s.id.pk, photo, { mime: 'image/jpeg', w: 10, h: 10 });
  await until(() => root.chat(bob.s.id.pk).some((m) => m.t === 'photo' && m.photo.ready));
  const m = root.chat(bob.s.id.pk).find((x) => x.t === 'photo');
  assert.deepEqual(await root.getPhoto(m.photo.id), photo);
  await until(() => fs.readdirSync(path.join(dir, 'blobs')).length === 0);
});

test('чужой не может скачать фото', async () => {
  const photo = _sodium.randombytes_buf(1000);
  await root.sendPhoto(bob.s.id.pk, photo);
  const sent = root.chat(bob.s.id.pk).find((x) => x.t === 'photo' && x.dir === 'out');
  const r = await alice._http('GET', `/api/blob/${sent.photo.id}`);
  assert.equal(r.ok, false);
});

test('офлайн-доставка: сообщения ждут и приходят при подключении', async () => {
  bob.close(); await sleep(100);
  await root.sendText(bob.s.id.pk, 'пока тебя нет');
  // то, что реально лежит в базе сервера, не содержит открытого текста
  const dbq = new DatabaseSync(path.join(dir, 'seed.db'), { readOnly: true });
  const rows = dbq.prepare('SELECT body FROM queue').all();
  dbq.close();
  assert.ok(rows.length >= 1);
  for (const r of rows) assert.ok(!r.body.includes('пока тебя нет') && !r.body.includes('text'));
  const before = bob.chat(root.s.id.pk).length;
  await bob.connect();
  await until(() => texts(bob, root.s.id.pk).includes('пока тебя нет'));
  assert.ok(bob.chat(root.s.id.pk).length > before);
});

test('одновременное начало диалога двумя сторонами', async () => {
  const { cl } = await joinVia(root, 'Карина');
  carol = cl;
  await until(() => root.contacts().some((m) => m.alias === 'Карина') && carol.contacts().length >= 1);
  await Promise.all([root.sendText(carol.s.id.pk, 'от отца'), carol.sendText(root.s.id.pk, 'от Карины')]);
  await until(() => texts(root, carol.s.id.pk).includes('от Карины') && texts(carol, root.s.id.pk).includes('от отца'));
  await root.sendText(carol.s.id.pk, 'дальше'); await carol.sendText(root.s.id.pk, 'и дальше');
  await until(() => texts(carol, root.s.id.pk).includes('дальше') && texts(root, carol.s.id.pk).includes('и дальше'));
});

test('лимит приглашений: четвёртое отвергается (лимит 3 в тесте)', async () => {
  // у root уже: Алиса, «Алиса-дубль»-токен t2, Карина = 3 неотменённых
  await assert.rejects(root.createInvite(), /Лимит/);
});

test('блокировка: только родитель или корень; дети переходят к родителю; бан закрывает доступ', async () => {
  await assert.rejects(carol.ban(bob.s.id.pk), /только тех/);
  const evil = (await joinVia(bob, 'Дима')).cl;
  await until(() => alice.contacts().some((m) => m.alias === 'Дима'));
  await alice.ban(bob.s.id.pk);
  await until(() => root.member(bob.s.id.pk)?.status === 'banned');
  await until(() => root.members.find((m) => m.pk === evil.s.id.pk)?.parent === alice.s.id.pk); // Дима → Алиса
  await assert.rejects(root.sendText(bob.s.id.pk, 'эй'), /недоступен/);
  const again = new SeedClient(_sodium, bob.s);
  await assert.rejects(again.connect(), /исключили/);
  // Дима по-прежнему может общаться (цепочка свидетельств остаётся валидной)
  await evil.sendText(root.s.id.pk, 'я тут');
  await until(() => texts(root, evil.s.id.pk).includes('я тут'));
  // и корень не блокируется
  await assert.rejects(alice.ban(root.s.id.pk), /нельзя|только/i);
});

test('подделка: свидетельство с чужим ключом не проходит регистрацию', async () => {
  const tok = await alice.createInvite();
  const parsed = await SeedClient.resolveInvite(_sodium, base, tok);
  const me = c.genIdentity();
  const cert = c.memberCert(parsed, me, 'Тихоня');
  cert.alias = 'Подмена'; // меняем имя после подписи: prekey-подписи верны, ломается только цепочка
  const spk = c.genSpk(me, 1), pq = c.genPq(me, 1);
  const r = await fetch(base + '/api/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cert, spk: spk.pk, spkId: 1, spkSig: spk.sig, pq: pq.pk, pqId: 1, pqSig: pq.sig }) });
  assert.equal(r.ok, false);
  assert.match((await r.json()).error, /Цепочка/);
});

test('HTTP: статика отдаётся с CSP, посторонние пути закрыты', async () => {
  const r = await fetch(base + '/');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal((await fetch(base + '/../package.json')).status, 404);
  assert.equal((await fetch(base + '/data/seed.db')).status, 404);
});

const dbRead = (sql, ...a) => { const d = new DatabaseSync(path.join(dir, 'seed.db')); try { return d.prepare(sql).all(...a); } finally { d.close(); } };
const dbWrite = (sql, ...a) => { const d = new DatabaseSync(path.join(dir, 'seed.db')); try { d.prepare(sql).run(...a); } finally { d.close(); } };
const opkCount = (pk) => dbRead('SELECT count(*) AS n FROM opks WHERE owner=?', pk)[0].n;
let dave;
let savedOldBundle;
const firstBody = [];

test('PQ обязателен: регистрация без постквантового ключа отвергается', async () => {
  const tok = await SeedClient.resolveInvite(_sodium, base, await alice.createInvite());
  const me = c.genIdentity(), cert = c.memberCert(tok, me, 'БезPQ'), spk = c.genSpk(me, 1);
  const r = await fetch(base + '/api/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cert, spk: spk.pk, spkId: 1, spkSig: spk.sig }) });
  assert.equal(r.ok, false);
  assert.match((await r.json()).error, /постквантов/);
  await alice.cancelInvite(tok.ik); // освобождаем место в лимите
});

test('одноразовые prekeys: клиент публикует запас, сервер выдаёт каждый один раз', async () => {
  // отзываем висящее приглашение из теста подделки, чтобы уложиться в лимит
  const pending = Object.entries(alice.s.invites).find(([, v]) => v.state === 'pending');
  if (pending) await alice.cancelInvite(pending[0]);
  dave = (await joinVia(alice, 'Дэйв')).cl;
  const pk = dave.s.id.pk;
  assert.equal(opkCount(pk), 50);
  assert.equal(Object.keys(dave.s.opks).length, 50);
  const orig = dave._decrypt.bind(dave);
  dave._decrypt = (from, body) => { firstBody.push([from, body]); return orig(from, body); };
  await until(() => root.member(pk));
  await root.sendText(pk, 'первое');
  await until(() => texts(dave, root.s.id.pk).includes('первое'));
  assert.equal(opkCount(pk), 49);                        // сервер выдал ровно один и удалил
  assert.equal(Object.keys(dave.s.opks).length, 49);     // получатель уничтожил приватную половину
});

test('повтор первого сообщения отвергается: одноразовый ключ уже сгорел', async () => {
  const [from, body] = firstBody[0];
  assert.ok(JSON.parse(body).init.opk != null && JSON.parse(body).init.ct.length > 1000); // PQ-шифртекст в рукопожатии
  dave.s.sessions[from] = []; // имитируем потерю сессии: злоумышленник подсовывает старое сообщение заново
  assert.throws(() => dave._decrypt(from, body), /одноразовый/);
});

test('запасной путь: без одноразовых ключей рукопожатие всё равно работает (и остаётся гибридным)', async () => {
  dbWrite('DELETE FROM opks WHERE owner=?', carol.s.id.pk);
  await until(() => dave.member(carol.s.id.pk));
  await dave.sendText(carol.s.id.pk, 'без одноразового');
  await until(() => texts(carol, dave.s.id.pk).includes('без одноразового'));
  const init = dave.s.sessions[carol.s.id.pk][0].init;
  assert.equal(init.opk, null);
  assert.ok(init.ct.length > 1000);
});

test('сбой публикации: у кого на сервере нет номера PQ-prekey, того не обойти «понижением», а при входе набор обновляется', async () => {
  dbWrite('UPDATE members SET pq_id=NULL WHERE pk=?', carol.s.id.pk);
  await assert.rejects(alice.sendText(carol.s.id.pk, 'классика?'), /не прошли проверку/);
  carol.close(); await sleep(100);
  await carol.connect();
  await alice.sendText(carol.s.id.pk, 'теперь можно');
  await until(() => texts(carol, alice.s.id.pk).includes('теперь можно'));
});

test('пополнение: когда запас ниже порога, клиент догружает ключи', async () => {
  const pk = dave.s.id.pk;
  dbWrite('DELETE FROM opks WHERE owner=? AND id>?', pk, 10);
  const low = opkCount(pk);
  assert.ok(low < 25);
  dave.close(); await sleep(100);
  await dave.connect();
  assert.equal(opkCount(pk), low + 50);
  assert.ok(Math.max(...Object.keys(dave.s.opks).map(Number)) >= 100);
});

test('сервер не принимает чужие или неподписанные одноразовые ключи', async () => {
  const mine = c.genOpk(dave.s.id, 9000);
  const stranger = c.genOpk(c.genIdentity(), 9001);
  await assert.rejects(dave.req('opk.upload', { keys: [stranger] }), /Подпись/);
  await assert.rejects(dave.req('opk.upload', { keys: [{ ...mine, sig: stranger.sig }] }), /Подпись/);
  await dave.req('opk.upload', { keys: [{ id: mine.id, pk: mine.pk, sig: mine.sig }] });
});

test('короткое приглашение: токен ≤128 знаков, цепочку клиент докачивает и проверяет, чужая цепочка не пройдёт', async () => {
  const token = await alice.createInvite();
  assert.ok(token.length <= 128);
  const tok = SeedClient.parseInvite(_sodium, token);
  assert.equal(tok.root, root.s.rootPk);
  const full = await SeedClient.resolveInvite(_sodium, base, token);
  assert.deepEqual(c.verifyCert(full.del.issuer, root.s.rootPk).path, ['Отец', 'Алиса']);
  // чужой корень в ссылке: проверка цепочки у клиента не проходит
  const forged = c.encodeToken(c.genIdentity().pk, tok.ikSk);
  await assert.rejects(SeedClient.resolveInvite(_sodium, base, forged), /недействительно/);
  // неизвестный ключ-приглашение
  const nope = c.encodeToken(tok.root, c.genIdentity().sk);
  await assert.rejects(SeedClient.resolveInvite(_sodium, base, nope), /недействительно|использовано/);
  await alice.cancelInvite(tok.ik);
  await assert.rejects(SeedClient.resolveInvite(_sodium, base, token), /недействительно|использовано/); // отозванное не отдаётся
});

test('ротация prekeys: старые ключи принимают отложенные сообщения, новые публикуются, старые со временем стираются', async () => {
  const pk = dave.s.id.pk;
  const before = { spk: dave.s.spk.id, pq: dave.s.pq.id };
  const oldBundle = (await alice.req('bundle', { pk })).bundle; // Алиса запомнила набор до ротации
  savedOldBundle = oldBundle;
  dave.s.prekeysAt = 0;                                          // «прошла неделя»
  dave.close(); await sleep(100);
  await dave.connect();
  assert.equal(dave.s.spk.id, before.spk + 1);
  assert.equal(dave.s.pq.id, before.pq + 1);
  assert.ok(dave.s.old.spk[before.spk] && dave.s.old.pq[before.pq]);
  const row = dbRead('SELECT spk_id, pq_id FROM members WHERE pk=?', pk)[0];
  assert.equal(row.spk_id, before.spk + 1);
  assert.equal(row.pq_id, before.pq + 1);
  // сообщение, начатое по старому набору, всё ещё читается
  const orig = alice.req.bind(alice);
  alice.req = (t, d) => (t === 'bundle' && d.pk === pk ? Promise.resolve({ bundle: oldBundle }) : orig(t, d));
  await alice.sendText(pk, 'по старому ключу');
  alice.req = orig;
  await until(() => texts(dave, alice.s.id.pk).includes('по старому ключу'));
  // свежий набор публикуется и проверяется
  const fresh = (await root.req('bundle', { pk })).bundle;
  assert.equal(c.verifyBundle(fresh, root.s.rootPk).ok, true);
  assert.equal(fresh.spkId, before.spk + 1);
  // по истечении срока хранения старые приватные ключи стираются (forward secrecy)
  dave.s.old.spk[before.spk].retired = 0; dave.s.old.pq[before.pq].retired = 0;
  dave.close(); await sleep(100);
  await dave.connect();
  assert.equal(dave.s.old.spk[before.spk], undefined);
  assert.equal(dave.s.old.pq[before.pq], undefined);
});

test('после стирания старого prekey рукопожатие по нему отвергается', async () => {
  const bundle = { ...savedOldBundle, opk: null };
  const x = c.x3dhInit(alice.s.id, bundle);
  const st = c.ratchetInitSender(x.SK, bundle.spk, x.ad);
  const pkt = c.ratchetEncrypt(st, c.encodePayload({ t: 'text', mid: 'late', text: 'поздно' }));
  const body = JSON.stringify({ v: 1, pkt, init: { ik: alice.s.id.pk, ek: x.ek, cert: alice.s.cert, ct: x.ct, opk: null, spk: x.spk, pq: x.pq } });
  dave.s.sessions[alice.s.id.pk] = [];
  assert.throws(() => dave._decrypt(alice.s.id.pk, body), /prekey неизвестен/);
});

test('на проводе нет открытых полей ratchet: в очереди сервера только шифртекст', async () => {
  const pk = carol.s.id.pk;
  carol.close(); await sleep(100);
  await root.sendText(pk, 'для оффлайн-проверки');
  const body = JSON.parse(dbRead('SELECT body FROM queue WHERE to_pk=? ORDER BY ts DESC LIMIT 1', pk)[0].body);
  assert.deepEqual(Object.keys(body.pkt).sort(), ['ct', 'eh', 'nonce']);
  assert.ok(!JSON.stringify(body).includes(root.s.sessions[pk][0].st.DHs.pk));
  await carol.connect();
  await until(() => texts(carol, root.s.id.pk).includes('для оффлайн-проверки'));
});
