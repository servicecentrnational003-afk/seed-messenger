// Seed — клиент без привязки к интерфейсу (браузер и Node).
// Весь ключевой материал живёт только в this.s (состояние), которое сохраняет UI.
import { createCore } from './core.js';

const MAX_PHOTO = 6 * 1024 * 1024;
const ROTATE_MS = 7 * 864e5;   // как часто менять подписанные prekeys
const RETAIN_MS = 32 * 864e5;  // сколько хранить старые приватные ключи (чуть дольше срока очереди на сервере — 30 дней)

async function post(base, p, data) {
  const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'Ошибка сети');
  return j;
}

export class SeedClient {
  constructor(S, state, hooks = {}) {
    this.S = S;
    this.c = createCore(S);
    this.s = state;
    this.mem = new Map();
    this.hooks = {
      savePhoto: async (id, bytes) => { this.mem.set(id, bytes); },
      loadPhoto: async (id) => this.mem.get(id),
      onChange: () => {},
      persist: async () => {}, // сохранить состояние на диск; вызывается до подтверждения и до отправки
      onEvent: () => {},
      ...hooks,
    };
    this.ws = null;
    this.rid = 1;
    this.pending = new Map();
    this.members = [];
    this.left = null;
    this.limit = null;
    this.chain = Promise.resolve();
    this.closed = false;
    // сессии старого формата (без шифрования заголовков) не совместимы — начнём заново при следующем сообщении
    for (const [pk, list] of Object.entries(this.s.sessions ?? {})) this.s.sessions[pk] = list.filter((x) => x.st?.v === 2);
  }

  // ---------- создание аккаунта ----------
  static newState(base, id, alias, cert, spk, pq, rootPk) {
    return { v: 3, base, id, alias, cert, rootPk,
      spk: { id: spk.id, pk: spk.pk, sk: spk.sk, sig: spk.sig }, pq: { id: pq.id, pk: pq.pk, sk: pq.sk, sig: pq.sig },
      old: { spk: {}, pq: {} }, prekeysAt: Date.now(), opks: {}, opkSeq: 1,
      invites: {}, inviteSeq: 0, sessions: {}, chats: {}, peers: {}, verified: {}, seen: {} };
  }
  static async createRoot(S, base, alias, code) {
    const c = createCore(S);
    const id = c.genIdentity(), cert = c.rootCert(id, alias), spk = c.genSpk(id, 1), pq = c.genPq(id, 1);
    await post(base, '/api/bootstrap', { cert, spk: spk.pk, spkId: 1, spkSig: spk.sig, pq: pq.pk, pqId: 1, pqSig: pq.sig, code });
    return SeedClient.newState(base, id, alias, cert, spk, pq, id.pk);
  }
  static parseInvite(S, text) {
    const c = createCore(S);
    const raw = text.includes('#join=') ? text.split('#join=')[1] : text;
    let tok;
    try { tok = c.parseToken(raw.trim()); } catch { throw new Error('Приглашение повреждено'); }
    tok.ik ??= tok.del?.ik;
    if (!tok.ikSk || !tok.root || !tok.ik) throw new Error('Приглашение повреждено');
    return tok;
  }
  // Короткое приглашение содержит только ключ корня и секрет; цепочку подписей докачиваем и проверяем сами.
  static async resolveInvite(S, base, text) {
    const c = createCore(S);
    const tok = SeedClient.parseInvite(S, text);
    if (!tok.del) {
      const r = await fetch(`${base}/api/invite/${tok.ik}`);
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'Приглашение недействительно');
      tok.del = j.del;
    }
    if (tok.del.ik !== tok.ik || !c.verifyDelegation(tok.del) || !c.verifyCert(tok.del.issuer, tok.root).ok) throw new Error('Приглашение недействительно');
    return tok;
  }
  static async join(S, base, inviteText, alias) {
    const c = createCore(S);
    const tok = await SeedClient.resolveInvite(S, base, inviteText);
    const id = c.genIdentity();
    const cert = c.memberCert(tok, id, alias);
    if (!c.verifyCert(cert, tok.root).ok) throw new Error('Приглашение недействительно');
    const spk = c.genSpk(id, 1), pq = c.genPq(id, 1);
    const r = await post(base, '/api/redeem', { cert, spk: spk.pk, spkId: 1, spkSig: spk.sig, pq: pq.pk, pqId: 1, pqSig: pq.sig });
    if (r.root !== tok.root) throw new Error('Сервер не принадлежит этому дереву');
    return SeedClient.newState(base, id, alias, cert, spk, pq, tok.root);
  }

  // ---------- соединение ----------
  connect() {
    return new Promise((resolve, reject) => {
      this.closed = false;
      const ws = new WebSocket(this.s.base.replace(/^http/, 'ws') + '/ws');
      this.ws = ws;
      let ready = false;
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.t === 'challenge') {
          ws.send(JSON.stringify({ t: 'auth', pk: this.s.id.pk, sig: this.c.sign('auth', [m.nonce], this.s.id.sk) }));
        } else if (m.t === 'denied') {
          reject(Object.assign(new Error(m.reason === 'banned' ? 'Вас исключили из дерева' : 'Сервер вас не знает'), { code: m.reason }));
        } else if (m.t === 'ready') {
          if (m.root !== this.s.rootPk) { reject(new Error('Корень сервера не совпал')); ws.close(); return; }
          this.members = m.members; this.left = m.left; this.limit = m.limit;
          ready = true;
          // перед работой: ротация подписанных prekeys и пополнение одноразовых
          this._maintainPrekeys().catch(() => {}).finally(() => {
            if (ws.readyState !== 1) return reject(new Error('Не удалось подключиться'));
            resolve(this);
            this.hooks.onEvent({ t: 'online' });
          });
        } else if (m.t === 'dir') {
          this.members = m.members; this.hooks.onEvent({ t: 'dir' });
        } else if (m.t === 'res') {
          const p = this.pending.get(m.rid);
          if (p) { this.pending.delete(m.rid); m.ok ? p.resolve(m) : p.reject(new Error(m.error)); }
        } else if (m.t === 'msg') {
          this._serial(() => this._receive(m));
        }
      };
      ws.onclose = (ev) => {
        for (const p of this.pending.values()) p.reject(new Error('Соединение потеряно'));
        this.pending.clear();
        if (!ready) reject(new Error('Не удалось подключиться'));
        this.hooks.onEvent({ t: 'offline', code: ev.code });
      };
      ws.onerror = () => {};
    });
  }
  close() { this.closed = true; this.ws?.close(); }

  // Prekeys. Подписанные (X25519 и ML-KEM) меняются раз в неделю: ключ, который украли позже,
  // уже не откроет сообщения, начатые после смены. Старые приватные половины живут ещё RETAIN_MS,
  // чтобы открыть первые сообщения, пролежавшие в очереди сервера. Одноразовые: запас 25–75 штук.
  async _maintainPrekeys() {
    const c = this.c, now = Date.now(), s = this.s;
    s.opks ??= {}; s.opkSeq ??= 1; s.old ??= { spk: {}, pq: {} };
    const st = await this.req('prekeys.status');
    const stale = !s.spk?.id || !s.pq?.id || st.spkId !== s.spk.id || st.pqId !== s.pq.id || now - (s.prekeysAt ?? 0) > ROTATE_MS;
    if (stale) {
      if (s.spk?.id) s.old.spk[s.spk.id] = { pk: s.spk.pk, sk: s.spk.sk, retired: now };
      if (s.pq?.id) s.old.pq[s.pq.id] = { pk: s.pq.pk, sk: s.pq.sk, retired: now };
      s.spk = c.genSpk(s.id, Math.max(s.spk?.id ?? 0, st.spkId ?? 0) + 1);
      s.pq = c.genPq(s.id, Math.max(s.pq?.id ?? 0, st.pqId ?? 0) + 1);
      s.prekeysAt = now;
      delete s.spkSig; // поле старого формата
      await this.hooks.persist(); // новые приватные ключи сохранены до публикации
      await this.req('prekeys.rotate', {
        spk: { id: s.spk.id, pk: s.spk.pk, sig: s.spk.sig },
        pq: { id: s.pq.id, pk: s.pq.pk, sig: s.pq.sig },
      });
    }
    for (const kind of ['spk', 'pq']) for (const [id, k] of Object.entries(s.old[kind])) if (now - k.retired > RETAIN_MS) delete s.old[kind][id];
    const n = Math.min(50, st.max - st.opks);
    if (st.opks >= 25 || n <= 0) { if (stale) await this.hooks.persist(); return; }
    const keys = [];
    for (let i = 0; i < n; i++) {
      const k = c.genOpk(s.id, s.opkSeq++);
      s.opks[k.id] = { pk: k.pk, sk: k.sk };
      keys.push({ id: k.id, pk: k.pk, sig: k.sig });
    }
    await this.hooks.persist(); // приватные ключи должны быть сохранены до публикации
    await this.req('opk.upload', { keys });
  }
  _spkById(id) { return this.s.spk?.id === id ? this.s.spk : (this.s.old?.spk?.[id] ?? null); }
  _pqById(id) { return this.s.pq?.id === id ? this.s.pq : (this.s.old?.pq?.[id] ?? null); }
  req(t, data = {}) {
    return new Promise((resolve, reject) => {
      if (this.ws?.readyState !== 1) return reject(new Error('Нет соединения'));
      const rid = this.rid++;
      const timer = setTimeout(() => { this.pending.delete(rid); reject(new Error('Сервер не ответил')); }, 15000);
      this.pending.set(rid, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.ws.send(JSON.stringify({ t, rid, ...data }));
    });
  }
  _serial(fn) {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => {});
    return run;
  }
  async _http(method, p, { body, to } = {}) {
    const ts = Date.now();
    const headers = { 'x-pk': this.s.id.pk, 'x-ts': String(ts), 'x-sig': this.c.sign('http', [method, p, String(ts), to ?? ''], this.s.id.sk) };
    if (to) headers['x-to'] = to;
    return fetch(this.s.base + p, { method, headers, body });
  }

  // ---------- справочник ----------
  member(pk) { return this.members.find((m) => m.pk === pk); }
  aliasOf(pk) { return this.member(pk)?.alias ?? this.s.peers[pk]?.alias ?? 'неизвестный'; }
  contacts() { return this.members.filter((m) => m.pk !== this.s.id.pk && m.status === 'active'); }
  isRoot() { return this.s.id.pk === this.s.rootPk; }
  safety(pk) { return this.c.safetyNumber(this.s.id.pk, pk); }

  // ---------- приглашения ----------
  async createInvite() {
    const slot = this.s.inviteSeq++;
    const exp = Date.now() + 7 * 864e5;
    const { del, ikSk } = this.c.makeDelegation(this.s.id, this.s.cert, slot, exp);
    const r = await this.req('invite.create', { del });
    this.left = r.left;
    const token = this.c.encodeToken(this.s.rootPk, ikSk);
    this.s.invites[del.ik] = { token, exp, state: 'pending', created: Date.now() };
    this.hooks.onChange();
    return token;
  }
  async refreshInvites() {
    const r = await this.req('invite.list');
    this.left = r.left; this.limit = r.limit;
    for (const i of r.invites) {
      const mine = this.s.invites[i.ik];
      if (mine) { mine.state = i.state === 'pending' && i.exp < Date.now() ? 'expired' : i.state; mine.usedBy = i.used_by; }
    }
    this.hooks.onChange();
    return this.s.invites;
  }
  async cancelInvite(ik) { await this.req('invite.cancel', { ik }); this.s.invites[ik].state = 'cancelled'; this.hooks.onChange(); await this.refreshInvites(); }
  async ban(pk) { await this.req('ban', { target: pk }); }

  // ---------- чат ----------
  chat(pk) { return (this.s.chats[pk] ??= []); }
  _addChat(pk, msg) {
    if (msg.mid && this.chat(pk).some((m) => m.mid === msg.mid && m.dir === msg.dir)) return null;
    this.chat(pk).push(msg);
    return msg;
  }

  async _receive(m) {
    let payload = null;
    try { payload = this._decrypt(m.from, m.body); } catch (e) { payload = null; }
    if (payload) await this._ingest(m.from, payload, m.ts);
    else this._addChat(m.from, { mid: 'x' + m.id, dir: 'in', ts: m.ts, t: 'sys', text: 'Не удалось расшифровать сообщение' });
    this.hooks.onChange();
    await this.hooks.persist(); // подтверждаем серверу только после сохранения состояния ratchet
    this.ws?.readyState === 1 && this.ws.send(JSON.stringify({ t: 'ack', id: m.id }));
    this.hooks.onEvent({ t: 'msg', from: m.from });
  }

  _decrypt(from, bodyStr) {
    const c = this.c, S = this.S;
    const b = JSON.parse(bodyStr);
    if (b.v !== 1 || !b.pkt) throw new Error('формат');
    const list = (this.s.sessions[from] ??= []);
    let sess = null, plain = null, isNew = false, usedOpk = null;
    if (b.init) {
      const vc = c.verifyCert(b.init.cert, this.s.rootPk);
      if (!vc.ok || b.init.cert.pk !== from || b.init.ik !== from) throw new Error('свидетельство');
      if (this.member(from)?.status === 'banned') throw new Error('заблокирован');
      sess = list.find((x) => x.ekId === b.init.ek);
      if (!sess) {
        const spk = this._spkById(b.init.spk), pq = this._pqById(b.init.pq);
        if (!spk || !pq) throw new Error('prekey неизвестен или уже удалён');
        const myOpk = b.init.opk != null ? (this.s.opks?.[b.init.opk] ?? null) : null;
        const r = c.x3dhRespond(this.s.id, spk, pq, myOpk, from, b.init);
        usedOpk = b.init.opk;
        sess = { st: c.ratchetInitReceiver(r.SK, spk, r.ad), initiator: false, ekId: b.init.ek, init: null, got: true };
        isNew = true;
      }
      plain = c.ratchetDecrypt(sess.st, b.pkt);
      this.s.peers[from] = { alias: b.init.cert.alias, path: vc.path };
    } else {
      for (const x of list) { try { plain = c.ratchetDecrypt(x.st, b.pkt); sess = x; break; } catch { /* пробуем следующую */ } }
      if (!sess) throw new Error('нет сессии');
    }
    if (isNew) {
      list.unshift(sess);
      if (usedOpk != null) delete this.s.opks[usedOpk]; // одноразовый ключ сгорает: повтор первого сообщения больше не пройдёт
    }
    sess.got = true; sess.init = null;
    list.splice(list.indexOf(sess), 1); list.unshift(sess);
    list.length = Math.min(list.length, 4);
    return c.decodePayload(plain);
  }

  async _ingest(from, p, ts) {
    if (p.t === 'text' && typeof p.text === 'string') {
      this._addChat(from, { mid: p.mid, dir: 'in', ts, t: 'text', text: p.text });
    } else if (p.t === 'photo' && typeof p.id === 'string') {
      const msg = this._addChat(from, { mid: p.mid, dir: 'in', ts, t: 'photo', photo: { id: p.id, key: p.key, nonce: p.nonce, mime: p.mime, w: p.w, h: p.h, ready: false } });
      if (msg) await this._fetchPhoto(msg).catch(() => {});
    }
  }

  async _fetchPhoto(msg) {
    const ph = msg.photo;
    const r = await this._http('GET', `/api/blob/${ph.id}`);
    if (!r.ok) throw new Error('фото недоступно');
    const bytes = this.c.decryptBlob(new Uint8Array(await r.arrayBuffer()), ph.key, ph.nonce);
    await this.hooks.savePhoto(ph.id, bytes);
    ph.ready = true;
    delete ph.key; delete ph.nonce; // ключ больше не нужен; фото хранится зашифрованным в хранилище
    this._http('DELETE', `/api/blob/${ph.id}`).catch(() => {});
  }
  async retryPhotos() {
    for (const list of Object.values(this.s.chats)) {
      for (const m of list) if (m.t === 'photo' && m.dir === 'in' && !m.photo.ready && m.photo.key) await this._fetchPhoto(m).catch(() => {});
    }
    this.hooks.onChange();
  }

  async _send(to, payload) {
    const c = this.c, S = this.S;
    const m = this.member(to);
    if (!m || m.status !== 'active') throw new Error('Получатель недоступен');
    const list = (this.s.sessions[to] ??= []);
    let sess = list[0];
    if (!sess) {
      const { bundle } = await this.req('bundle', { pk: to });
      const vb = c.verifyBundle(bundle, this.s.rootPk);
      if (!vb.ok) throw new Error('Ключи собеседника не прошли проверку');
      const x = c.x3dhInit(this.s.id, bundle);
      sess = { st: c.ratchetInitSender(x.SK, bundle.spk, x.ad), initiator: true, ekId: x.ek, got: false,
        init: { ik: this.s.id.pk, ek: x.ek, cert: this.s.cert, ct: x.ct, opk: x.opk, spk: x.spk, pq: x.pq } };
      list.unshift(sess);
      this.s.peers[to] = { alias: bundle.cert.alias, path: vb.path };
    }
    const pkt = c.ratchetEncrypt(sess.st, c.encodePayload(payload));
    const body = JSON.stringify({ v: 1, pkt, ...(sess.got ? {} : { init: sess.init }) });
    await this.hooks.persist(); // продвинутый ratchet не должен потеряться, если вкладку закроют
    await this.req('send', { to, body });
  }

  sendText(to, text) {
    return this._serial(async () => {
      text = String(text).trim();
      if (!text) return;
      if (text.length > 4000) throw new Error('Слишком длинное сообщение (максимум 4000 знаков)');
      const mid = this.c.randomId(8), ts = Date.now();
      await this._send(to, { t: 'text', mid, text });
      this._addChat(to, { mid, dir: 'out', ts, t: 'text', text });
      this.hooks.onChange();
    });
  }

  // bytes — уже очищенное от метаданных изображение (UI перекодирует через canvas)
  sendPhoto(to, bytes, { mime = 'image/jpeg', w = 0, h = 0 } = {}) {
    return this._serial(async () => {
      if (bytes.length > MAX_PHOTO) throw new Error('Фото слишком большое');
      const m = this.member(to);
      if (!m || m.status !== 'active') throw new Error('Получатель недоступен');
      const enc = this.c.encryptBlob(bytes);
      const id = this.c.randomId(16);
      const r = await this._http('PUT', `/api/blob/${id}`, { body: enc.ct, to });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Не удалось загрузить фото');
      const mid = this.c.randomId(8), ts = Date.now();
      await this._send(to, { t: 'photo', mid, id, key: enc.key, nonce: enc.nonce, mime, w, h });
      await this.hooks.savePhoto(id, bytes);
      this._addChat(to, { mid, dir: 'out', ts, t: 'photo', photo: { id, mime, w, h, ready: true } });
      this.hooks.onChange();
    });
  }
  getPhoto(id) { return this.hooks.loadPhoto(id); }
}
