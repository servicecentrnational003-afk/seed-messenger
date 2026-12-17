// Seed — сервер. Видит только шифртекст, публичные ключи и время.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { WebSocketServer } from 'ws';
import _sodium from 'libsodium-wrappers-sumo';
import { createCore } from '../shared/core.js';
import { STATIC, transform } from './static-map.js';

await _sodium.ready;
const core = createCore(_sodium);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? '127.0.0.1';
const DATA_DIR = path.resolve(process.env.DATA_DIR ?? path.join(ROOT, 'data'));
const INVITE_LIMIT = Number(process.env.INVITE_LIMIT ?? 10);
const MAX_BLOB = 8 * 1024 * 1024;
const MAX_BODY = 100 * 1024;
const MAX_QUEUE = 1000;
const MAX_OPKS = 150;
const QUEUE_TTL = 30 * 864e5;
const BLOB_TTL = 7 * 864e5;
const INVITE_MAX_TTL = 30 * 864e5;

fs.mkdirSync(path.join(DATA_DIR, 'blobs'), { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'seed.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
  CREATE TABLE IF NOT EXISTS members (
    pk TEXT PRIMARY KEY, alias TEXT NOT NULL, alias_lc TEXT NOT NULL UNIQUE,
    cert TEXT NOT NULL, spk TEXT NOT NULL, spk_sig TEXT NOT NULL,
    parent TEXT, status TEXT NOT NULL DEFAULT 'active', created INTEGER NOT NULL, pq TEXT, pq_sig TEXT);
  CREATE TABLE IF NOT EXISTS opks (owner TEXT NOT NULL, id INTEGER NOT NULL, pk TEXT NOT NULL, sig TEXT NOT NULL, PRIMARY KEY(owner, id));
  CREATE TABLE IF NOT EXISTS invites (
    ik TEXT PRIMARY KEY, inviter TEXT NOT NULL, exp INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending', used_by TEXT, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS queue (
    id TEXT PRIMARY KEY, to_pk TEXT NOT NULL, from_pk TEXT NOT NULL, ts INTEGER NOT NULL, body TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS queue_to ON queue(to_pk, ts);
  CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, owner TEXT NOT NULL, to_pk TEXT NOT NULL, ts INTEGER NOT NULL);
`);
// миграция старых баз: колонки постквантового prekey
const addCol = (table, col, type) => {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
};
addCol('members', 'pq', 'TEXT'); addCol('members', 'pq_sig', 'TEXT');
addCol('members', 'spk_id', 'INTEGER'); addCol('members', 'pq_id', 'INTEGER');
addCol('invites', 'del', 'TEXT');
const q = (sql) => db.prepare(sql);
const S_ = {
  getMeta: q('SELECT v FROM meta WHERE k=?'), setMeta: q('INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)'),
  member: q('SELECT * FROM members WHERE pk=?'), memberByAlias: q('SELECT pk FROM members WHERE alias_lc=?'),
  allMembers: q('SELECT pk,alias,status,parent FROM members ORDER BY created'),
  countMembers: q('SELECT count(*) AS n FROM members'),
  addMember: q('INSERT INTO members(pk,alias,alias_lc,cert,spk,spk_sig,parent,created,pq,pq_sig,spk_id,pq_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)'),
  setPrekeys: q('UPDATE members SET spk=?, spk_sig=?, spk_id=?, pq=?, pq_sig=?, pq_id=? WHERE pk=?'),
  addOpk: q('INSERT OR IGNORE INTO opks(owner,id,pk,sig) VALUES(?,?,?,?)'), countOpks: q('SELECT count(*) AS n FROM opks WHERE owner=?'),
  nextOpk: q('SELECT id,pk,sig FROM opks WHERE owner=? ORDER BY id LIMIT 1'), delOpk: q('DELETE FROM opks WHERE owner=? AND id=?'),
  dropOpks: q('DELETE FROM opks WHERE owner=?'),
  setStatus: q('UPDATE members SET status=? WHERE pk=?'), reparent: q('UPDATE members SET parent=? WHERE parent=?'),
  invite: q('SELECT * FROM invites WHERE ik=?'), addInvite: q('INSERT INTO invites(ik,inviter,exp,created,del) VALUES(?,?,?,?,?)'),
  countInvites: q("SELECT count(*) AS n FROM invites WHERE inviter=? AND state!='cancelled'"),
  listInvites: q('SELECT i.ik,i.state,i.exp,m.alias AS used_by FROM invites i LEFT JOIN members m ON m.pk=i.used_by WHERE i.inviter=? ORDER BY i.created'),
  setInvite: q('UPDATE invites SET state=?, used_by=? WHERE ik=?'),
  cancelInvitesOf: q("UPDATE invites SET state='cancelled' WHERE inviter=? AND state='pending'"),
  addMsg: q('INSERT INTO queue(id,to_pk,from_pk,ts,body) VALUES(?,?,?,?,?)'),
  countQueue: q('SELECT count(*) AS n FROM queue WHERE to_pk=?'),
  pending: q('SELECT id,from_pk AS "from",ts,body FROM queue WHERE to_pk=? ORDER BY ts LIMIT 500'),
  ack: q('DELETE FROM queue WHERE id=? AND to_pk=?'), dropQueueTo: q('DELETE FROM queue WHERE to_pk=? OR from_pk=?'),
  oldQueue: q('DELETE FROM queue WHERE ts<?'),
  addBlob: q('INSERT INTO blobs(id,owner,to_pk,ts) VALUES(?,?,?,?)'), blob: q('SELECT * FROM blobs WHERE id=?'),
  delBlob: q('DELETE FROM blobs WHERE id=?'), oldBlobs: q('SELECT id FROM blobs WHERE ts<?'),
};
const meta = (k) => S_.getMeta.get(k)?.v ?? null;
const rootPk = () => meta('root_pk');

let bootstrapCode = process.env.BOOTSTRAP_CODE ?? null;
if (!rootPk()) {
  bootstrapCode ??= crypto.randomBytes(9).toString('base64url');
  console.log(`\n  Корень ещё не создан. Код создания: ${bootstrapCode}\n`);
}

// ---------- утилиты ----------
const rate = new Map();
function limited(ip, key, max, windowMs) {
  const k = key + ip, now = Date.now();
  const r = rate.get(k);
  if (!r || r.reset < now) { rate.set(k, { n: 1, reset: now + windowMs }); return false; }
  return ++r.n > max;
}
setInterval(() => { const now = Date.now(); for (const [k, r] of rate) if (r.reset < now) rate.delete(k); }, 60_000).unref();

const validAlias = (a) => typeof a === 'string' && a.trim() === a && a.length >= 2 && a.length <= 24 && /^[\p{L}\p{N} _.-]+$/u.test(a);
const validB64 = (s, n) => typeof s === 'string' && /^[A-Za-z0-9_-]+$/.test(s) && (n ? s.length === n : s.length < 100_000);
const PK_LEN = 43; // 32 байта в base64url без заполнения
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

function dirFor(me) {
  const meRow = S_.member.get(me);
  const isRoot = me === rootPk();
  return S_.allMembers.all().map((r) => ({
    pk: r.pk, alias: r.alias, status: r.status,
    // Дерево целиком видит только корень; остальные — своего родителя и своих детей.
    parent: isRoot || r.parent === me || r.pk === meRow?.parent ? r.parent : undefined,
  }));
}

// ---------- WebSocket ----------
const online = new Map(); // pk -> ws
function pushDirs() {
  for (const [pk, ws] of online) send(ws, { t: 'dir', members: dirFor(pk) });
}
const send = (ws, obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };

class Err extends Error {}
const handlers = {
  send(me, m) {
    const to = S_.member.get(m.to);
    if (!to || to.status !== 'active') throw new Err('Получатель недоступен');
    if (m.to === me) throw new Err('Нельзя писать себе');
    if (typeof m.body !== 'string' || m.body.length > MAX_BODY) throw new Err('Сообщение слишком большое');
    if (S_.countQueue.get(m.to).n >= MAX_QUEUE) throw new Err('Очередь получателя переполнена');
    const id = crypto.randomBytes(12).toString('base64url');
    const ts = Date.now();
    S_.addMsg.run(id, m.to, me, ts, m.body);
    const ws = online.get(m.to);
    if (ws) send(ws, { t: 'msg', id, from: me, ts, body: m.body });
    return {};
  },
  ack(me, m) { S_.ack.run(String(m.id), me); return {}; },
  bundle(me, m) {
    const r = S_.member.get(String(m.pk));
    if (!r || r.status !== 'active') throw new Err('Участник не найден');
    const o = S_.nextOpk.get(r.pk);
    if (o) S_.delOpk.run(r.pk, o.id); // одноразовый: больше никому не выдаётся
    return { bundle: { pk: r.pk, cert: JSON.parse(r.cert), spk: r.spk, spkId: r.spk_id, spkSig: r.spk_sig, pq: r.pq, pqId: r.pq_id, pqSig: r.pq_sig, opk: o ? { id: o.id, pk: o.pk, sig: o.sig } : null } };
  },
  'prekeys.status'(me) {
    const r = S_.member.get(me);
    return { opks: S_.countOpks.get(me).n, max: MAX_OPKS, spkId: r.spk_id ?? null, pqId: r.pq_id ?? null };
  },
  // Ротация долгоживущих prekeys: номера только растут, подписи проверяются по ключу участника.
  'prekeys.rotate'(me, m) {
    const r = S_.member.get(me), sp = m.spk, pq = m.pq;
    if (!sp || !pq || !Number.isInteger(sp.id) || !Number.isInteger(pq.id) || sp.id < 1 || pq.id < 1 || sp.id > 1e9 || pq.id > 1e9) throw new Err('Неверные номера prekey');
    if (sp.id <= (r.spk_id ?? 0) || pq.id <= (r.pq_id ?? 0)) throw new Err('Номер prekey должен расти');
    if (!validB64(sp.pk, PK_LEN) || !validB64(sp.sig) || !core.verify(sp.sig, 'spk', [String(sp.id), sp.pk], me)) throw new Err('Подпись prekey неверна');
    if (!validB64(pq.pk) || !validB64(pq.sig) || !core.verify(pq.sig, 'pq', [String(pq.id), pq.pk], me)) throw new Err('Подпись PQ-ключа неверна');
    S_.setPrekeys.run(sp.pk, sp.sig, sp.id, pq.pk, pq.sig, pq.id, me);
    return {};
  },
  'opk.upload'(me, m) {
    if (!Array.isArray(m.keys) || m.keys.length < 1 || m.keys.length > 100) throw new Err('Неверный набор ключей');
    if (S_.countOpks.get(me).n + m.keys.length > MAX_OPKS) throw new Err('Слишком много одноразовых ключей');
    for (const k of m.keys) {
      if (!Number.isInteger(k.id) || k.id < 1 || k.id > 1e9 || !validB64(k.pk, PK_LEN) || !validB64(k.sig) || !core.verify(k.sig, 'opk', [String(k.id), k.pk], me)) throw new Err('Подпись одноразового ключа неверна');
    }
    for (const k of m.keys) S_.addOpk.run(me, k.id, k.pk, k.sig);
    return { opks: S_.countOpks.get(me).n };
  },
  dir(me) { return { members: dirFor(me) }; },
  'invite.create'(me, m) {
    const d = m.del;
    if (!d?.issuer || d.issuer.pk !== me) throw new Err('Приглашение подписано не вами');
    if (!core.verifyCert(d.issuer, rootPk()).ok || !core.verifyDelegation(d)) throw new Err('Недействительная подпись');
    if (!validB64(d.ik, PK_LEN)) throw new Err('Плохой ключ');
    const now = Date.now();
    if (!Number.isFinite(d.exp) || d.exp < now || d.exp > now + INVITE_MAX_TTL) throw new Err('Недопустимый срок приглашения');
    if (S_.invite.get(d.ik)) throw new Err('Такое приглашение уже есть');
    if (S_.countInvites.get(me).n >= INVITE_LIMIT) throw new Err(`Лимит приглашений исчерпан (${INVITE_LIMIT})`);
    S_.addInvite.run(d.ik, me, d.exp, now, JSON.stringify(d));
    return { left: INVITE_LIMIT - S_.countInvites.get(me).n };
  },
  'invite.cancel'(me, m) {
    const i = S_.invite.get(String(m.ik));
    if (!i || i.inviter !== me || i.state !== 'pending') throw new Err('Нельзя отозвать');
    S_.setInvite.run('cancelled', null, i.ik);
    return {};
  },
  'invite.list'(me) {
    return { invites: S_.listInvites.all(me), left: INVITE_LIMIT - S_.countInvites.get(me).n, limit: INVITE_LIMIT };
  },
  ban(me, m) {
    const t = S_.member.get(String(m.target));
    if (!t || t.status !== 'active') throw new Err('Участник не найден');
    if (t.pk === rootPk()) throw new Err('Корень заблокировать нельзя');
    if (me !== rootPk() && t.parent !== me) throw new Err('Блокировать можно только тех, кого вы пригласили');
    S_.setStatus.run('banned', t.pk);
    S_.reparent.run(t.parent, t.pk); // дети исключённого переходят к его родителю
    S_.cancelInvitesOf.run(t.pk);
    S_.dropQueueTo.run(t.pk, t.pk);
    S_.dropOpks.run(t.pk);
    const ws = online.get(t.pk);
    if (ws) { online.delete(t.pk); ws.close(4003, 'banned'); }
    pushDirs();
    return {};
  },
};

const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
wss.on('connection', (ws) => {
  const nonce = crypto.randomBytes(24).toString('base64url');
  let me = null;
  send(ws, { t: 'challenge', nonce });
  const authTimer = setTimeout(() => { if (!me) ws.close(4001, 'auth timeout'); }, 10_000);
  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch { return ws.close(4002, 'bad json'); }
    if (!me) {
      if (m.t !== 'auth') return ws.close(4002, 'auth required');
      const row = validB64(m.pk, PK_LEN) ? S_.member.get(m.pk) : null;
      if (!row || row.status !== 'active' || !core.verify(m.sig, 'auth', [nonce], m.pk)) {
        send(ws, { t: 'denied', reason: row?.status === 'banned' ? 'banned' : 'unknown' });
        return ws.close(4003, 'denied');
      }
      me = m.pk;
      clearTimeout(authTimer);
      const old = online.get(me);
      if (old) { old.replaced = true; old.close(4000, 'replaced'); }
      online.set(me, ws);
      const li = handlers['invite.list'](me);
      send(ws, { t: 'ready', root: rootPk(), members: dirFor(me), left: li.left, limit: li.limit });
      for (const p of S_.pending.all(me)) send(ws, { t: 'msg', ...p });
      return;
    }
    const h = handlers[m.t];
    if (!h) return send(ws, { t: 'res', rid: m.rid, ok: false, error: 'unknown' });
    if (limited(me, 'ws', 120, 10_000)) return send(ws, { t: 'res', rid: m.rid, ok: false, error: 'Слишком часто' });
    try { send(ws, { t: 'res', rid: m.rid, ok: true, ...h(me, m) }); }
    catch (e) { send(ws, { t: 'res', rid: m.rid, ok: false, error: e instanceof Err ? e.message : 'Ошибка сервера' }); if (!(e instanceof Err)) console.error(e); }
  });
  ws.on('close', () => { clearTimeout(authTimer); if (me && online.get(me) === ws) online.delete(me); });
});

// ---------- HTTP ----------
const MIME = { '.webmanifest': 'application/manifest+json', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const APP_ORIGIN = 'https://appassets.androidplatform.net';
const HEADERS = {
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'cache-control': 'no-store',
  'content-security-policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
};
const json = (res, code, obj) => { res.writeHead(code, { ...HEADERS, 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
async function readBody(req, max) {
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > max) throw new Err('Слишком большой запрос'); chunks.push(c); }
  return Buffer.concat(chunks);
}
const ip = (req) => req.socket.remoteAddress ?? '?';

function authHttp(req, method, p, to) {
  const pk = req.headers['x-pk'], ts = Number(req.headers['x-ts']), sig = req.headers['x-sig'];
  if (!validB64(pk, PK_LEN) || !Number.isFinite(ts) || Math.abs(Date.now() - ts) > 5 * 60_000) throw new Err('Нет доступа');
  const row = S_.member.get(pk);
  if (!row || row.status !== 'active') throw new Err('Нет доступа');
  if (!core.verify(String(sig), 'http', [method, p, String(ts), to ?? ''], pk)) throw new Err('Нет доступа');
  return pk;
}

async function api(req, res, url) {
  const p = url.pathname;
  if (req.method === 'GET' && p === '/api/state') {
    return json(res, 200, { bootstrapped: !!rootPk(), inviteLimit: INVITE_LIMIT });
  }
  const im = p.match(/^\/api\/invite\/([A-Za-z0-9_-]{43})$/);
  if (req.method === 'GET' && im) {
    if (limited(ip(req), 'inv', 60, 60_000)) return json(res, 429, { error: 'Слишком часто' });
    const inv = S_.invite.get(im[1]);
    if (!inv || inv.state !== 'pending' || inv.exp < Date.now() || !inv.del) return json(res, 404, { error: 'Приглашение недействительно или уже использовано' });
    return json(res, 200, { del: JSON.parse(inv.del) });
  }
  if (req.method === 'POST' && (p === '/api/bootstrap' || p === '/api/redeem')) {
    if (limited(ip(req), 'reg', 20, 60_000)) return json(res, 429, { error: 'Слишком часто' });
    const b = JSON.parse((await readBody(req, 64 * 1024)).toString() || '{}');
    const { cert, spk, spkSig, pq, pqSig, spkId, pqId } = b;
    if (!cert || !validB64(spk, PK_LEN) || !validB64(spkSig) || !validB64(cert.pk, PK_LEN) || !validAlias(cert.alias)) throw new Err('Неверные данные');
    if (!validB64(pq) || !validB64(pqSig)) throw new Err('Нет постквантового ключа');
    if (!Number.isInteger(spkId) || !Number.isInteger(pqId) || spkId < 1 || pqId < 1) throw new Err('Нет номеров prekey');
    if (!core.verify(spkSig, 'spk', [String(spkId), spk], cert.pk)) throw new Err('Подпись prekey неверна');
    if (!core.verify(pqSig, 'pq', [String(pqId), pq], cert.pk)) throw new Err('Подпись PQ-ключа неверна');
    if (S_.memberByAlias.get(cert.alias.toLowerCase())) throw new Err('Это имя уже занято');
    if (S_.member.get(cert.pk)) throw new Err('Ключ уже зарегистрирован');
    if (p === '/api/bootstrap') {
      if (rootPk() || S_.countMembers.get().n > 0) throw new Err('Корень уже создан');
      if (!bootstrapCode || !safeEq(b.code ?? '', bootstrapCode)) throw new Err('Неверный код создания');
      if (!cert.root || !core.verifyCert(cert, cert.pk).ok) throw new Err('Свидетельство корня недействительно');
      S_.setMeta.run('root_pk', cert.pk);
      S_.addMember.run(cert.pk, cert.alias, cert.alias.toLowerCase(), JSON.stringify(cert), spk, spkSig, null, Date.now(), pq, pqSig, spkId, pqId);
      bootstrapCode = null;
    } else {
      if (!rootPk()) throw new Err('Корень ещё не создан');
      if (cert.root || !core.verifyCert(cert, rootPk()).ok) throw new Err('Цепочка приглашений недействительна');
      const inv = S_.invite.get(cert.del.ik);
      if (!inv || inv.state !== 'pending') throw new Err('Приглашение недействительно или уже использовано');
      if (inv.exp < Date.now()) throw new Err('Срок приглашения истёк');
      if (inv.inviter !== cert.del.issuer.pk) throw new Err('Приглашение недействительно');
      const inviter = S_.member.get(inv.inviter);
      if (!inviter || inviter.status !== 'active') throw new Err('Пригласивший заблокирован');
      S_.addMember.run(cert.pk, cert.alias, cert.alias.toLowerCase(), JSON.stringify(cert), spk, spkSig, inv.inviter, Date.now(), pq, pqSig, spkId, pqId);
      S_.setInvite.run('used', cert.pk, inv.ik);
    }
    pushDirs();
    return json(res, 200, { ok: true, root: rootPk() });
  }
  const bm = p.match(/^\/api\/blob\/([A-Za-z0-9_-]{16,32})$/);
  if (bm) {
    const id = bm[1], file = path.join(DATA_DIR, 'blobs', id);
    if (req.method === 'PUT') {
      const to = String(req.headers['x-to'] ?? '');
      const me = authHttp(req, 'PUT', p, to);
      const target = S_.member.get(to);
      if (!target || target.status !== 'active') throw new Err('Получатель недоступен');
      if (S_.blob.get(id)) throw new Err('Занято');
      const data = await readBody(req, MAX_BLOB);
      fs.writeFileSync(file, data);
      S_.addBlob.run(id, me, to, Date.now());
      return json(res, 200, { ok: true });
    }
    const b = S_.blob.get(id);
    if (req.method === 'GET') {
      const me = authHttp(req, 'GET', p, '');
      if (!b || b.to_pk !== me) throw new Err('Не найдено');
      res.writeHead(200, { ...HEADERS, 'content-type': 'application/octet-stream' });
      return res.end(fs.readFileSync(file));
    }
    if (req.method === 'DELETE') {
      const me = authHttp(req, 'DELETE', p, '');
      if (b && (b.to_pk === me || b.owner === me)) { S_.delBlob.run(id); fs.rmSync(file, { force: true }); }
      return json(res, 200, { ok: true });
    }
  }
  return json(res, 404, { error: 'Не найдено' });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) {
      // CORS только для Android-приложения: его страница живёт на этом адресе внутри приложения. Остальным сайтам доступ закрыт.
      if (req.headers.origin === APP_ORIGIN) {
        res.setHeader('access-control-allow-origin', APP_ORIGIN);
        res.setHeader('vary', 'origin');
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'access-control-allow-methods': 'GET, POST, PUT, DELETE', 'access-control-allow-headers': 'content-type, x-pk, x-ts, x-sig, x-to', 'access-control-max-age': '600' });
          return res.end();
        }
      }
      return await api(req, res, url);
    }
    const rel = STATIC[url.pathname];
    if (!rel || req.method !== 'GET') { res.writeHead(404, HEADERS); return res.end('Not found'); }
    const data = transform(url.pathname, fs.readFileSync(path.join(ROOT, rel)));
    res.writeHead(200, { ...HEADERS, 'content-type': MIME[path.extname(rel)] ?? 'application/octet-stream' });
    res.end(data);
  } catch (e) {
    if (e instanceof Err) return json(res, 400, { error: e.message });
    if (e instanceof SyntaxError) return json(res, 400, { error: 'Неверный запрос' });
    console.error(e);
    json(res, 500, { error: 'Ошибка сервера' });
  }
});
server.on('upgrade', (req, socket, head) => {
  if (new URL(req.url, 'http://x').pathname !== '/ws') return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

function cleanup() {
  S_.oldQueue.run(Date.now() - QUEUE_TTL);
  for (const { id } of S_.oldBlobs.all(Date.now() - BLOB_TTL)) { S_.delBlob.run(id); fs.rmSync(path.join(DATA_DIR, 'blobs', id), { force: true }); }
}
cleanup();
setInterval(cleanup, 3600_000).unref();

server.listen(PORT, HOST, () => console.log(`Seed: http://${HOST}:${server.address().port}`));
export { server };
