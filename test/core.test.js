import test from 'node:test';
import assert from 'node:assert/strict';
import _sodium from 'libsodium-wrappers-sumo';
import { createCore } from '../shared/core.js';

await _sodium.ready;
const c = createCore(_sodium);

function tree() {
  const root = c.genIdentity();
  const rc = c.rootCert(root, 'Отец');
  const mk = (parentId, parentCert, alias, slot = 0) => {
    const { del, ikSk } = c.makeDelegation(parentId, parentCert, slot, Date.now() + 1e6);
    const id = c.genIdentity();
    const cert = c.memberCert({ del, ikSk }, id, alias);
    return { id, cert };
  };
  const alice = mk(root, rc, 'Алиса');
  const bob = mk(alice.id, alice.cert, 'Боб');
  return { root, rc, alice, bob, mk };
}

test('цепочка свидетельств: валидная проверяется, путь верный', () => {
  const t = tree();
  const v = c.verifyCert(t.bob.cert, t.root.pk);
  assert.equal(v.ok, true);
  assert.deepEqual(v.path, ['Отец', 'Алиса', 'Боб']);
  assert.equal(v.parent, t.alice.id.pk);
});

test('цепочка: чужой корень, подмена алиаса и ключа отвергаются', () => {
  const t = tree();
  assert.equal(c.verifyCert(t.bob.cert, c.genIdentity().pk).ok, false);
  const forged = structuredClone(t.bob.cert); forged.alias = 'Админ';
  assert.equal(c.verifyCert(forged, t.root.pk).ok, false);
  const forged2 = structuredClone(t.bob.cert); forged2.pk = c.genIdentity().pk;
  assert.equal(c.verifyCert(forged2, t.root.pk).ok, false);
  // самозваный «корень»
  const evil = c.genIdentity();
  assert.equal(c.verifyCert(c.rootCert(evil, 'Отец'), t.root.pk).ok, false);
});

test('цепочка: нельзя вписать себя без подписи приглашающего', () => {
  const t = tree();
  const me = c.genIdentity();
  const fakeIk = c.genIdentity();
  const del = { ik: fakeIk.pk, issuer: t.alice.cert, slot: 0, exp: Date.now() + 1e6, sig: c.sign('invite', ['x'], me.sk) };
  const cert = c.memberCert({ del, ikSk: fakeIk.sk }, me, 'Хакер');
  assert.equal(c.verifyCert(cert, t.root.pk).ok, false);
});

function bobKeys(t, nOpk = 1) {
  const spk = c.genSpk(t.bob.id, 1), pq = c.genPq(t.bob.id, 1);
  const opks = {};
  for (let i = 1; i <= nOpk; i++) opks[i] = c.genOpk(t.bob.id, i);
  return { spk, pq, opks };
}
function bundleOf(t, k, opkId = 1) {
  const o = k.opks[opkId];
  return { pk: t.bob.id.pk, cert: t.bob.cert, spk: k.spk.pk, spkId: 1, spkSig: k.spk.sig, pq: k.pq.pk, pqId: 1, pqSig: k.pq.sig,
    opk: o ? { id: o.id, pk: o.pk, sig: o.sig } : null };
}
function handshake(t, k, bundle) {
  const x = c.x3dhInit(t.alice.id, bundle);
  const init = { ek: x.ek, ct: x.ct, opk: x.opk, spk: x.spk, pq: x.pq };
  const r = c.x3dhRespond(t.bob.id, k.spk, k.pq, x.opk != null ? k.opks[x.opk] : null, t.alice.id.pk, init);
  return { x, init, r };
}
function session(t) {
  const k = bobKeys(t);
  const bundle = bundleOf(t, k);
  assert.equal(c.verifyBundle(bundle, t.root.pk).ok, true);
  const { x, r } = handshake(t, k, bundle);
  assert.deepEqual(x.SK, r.SK);
  const a = c.ratchetInitSender(x.SK, bundle.spk, x.ad);
  const b = c.ratchetInitReceiver(r.SK, k.spk, r.ad);
  return { a, b };
}
const enc = (st, s) => c.ratchetEncrypt(st, c.encodePayload({ t: 'text', text: s }));
const dec = (st, pkt) => c.decodePayload(c.ratchetDecrypt(st, pkt)).text;

test('X3DH + ratchet: диалог в обе стороны', () => {
  const { a, b } = session(tree());
  assert.equal(dec(b, enc(a, 'привет')), 'привет');
  assert.equal(dec(b, enc(a, 'второе')), 'второе');
  assert.equal(dec(a, enc(b, 'ответ')), 'ответ');
  assert.equal(dec(b, enc(a, 'ещё')), 'ещё');
});

test('ratchet: потерянные и переставленные сообщения', () => {
  const { a, b } = session(tree());
  const p1 = enc(a, 'один'), p2 = enc(a, 'два'), p3 = enc(a, 'три');
  assert.equal(dec(b, p3), 'три');
  assert.equal(dec(b, p1), 'один');
  assert.equal(dec(b, p2), 'два');
  const r = enc(b, 'ответ');
  assert.equal(dec(a, r), 'ответ');
  const q1 = enc(a, 'q1'), q2 = enc(a, 'q2');
  assert.equal(dec(b, q2), 'q2');
  assert.equal(dec(b, q1), 'q1');
});

test('ratchet: повтор и подмена отвергаются, состояние не портится', () => {
  const { a, b } = session(tree());
  const p1 = enc(a, 'раз');
  assert.equal(dec(b, p1), 'раз');
  assert.throws(() => dec(b, p1));
  const p2 = enc(a, 'два');
  const bad = structuredClone(p2);
  bad.ct = bad.ct.slice(0, -2) + (bad.ct.endsWith('A') ? 'BB' : 'AA');
  assert.throws(() => dec(b, bad));
  assert.equal(dec(b, p2), 'два'); // после неудачи состояние цело
  const badH = structuredClone(enc(a, 'три'));
  const eh = c.unb64(badH.eh); eh[30] ^= 1; badH.eh = c.b64(eh);
  assert.throws(() => dec(b, badH));
});

test('forward secrecy: ключи цепочки меняются, старый шифртекст не открыть новым состоянием', () => {
  const { a, b } = session(tree());
  const p1 = enc(a, 'секрет');
  const snapshotBefore = structuredClone(b);
  assert.equal(dec(b, p1), 'секрет');
  assert.notEqual(b.CKr, snapshotBefore.CKr);
  assert.throws(() => dec(b, p1));
});

test('padding: длина шифртекста скрывает точный размер', () => {
  const { a } = session(tree());
  const len = (s) => c.unb64(enc(a, s).ct).length;
  assert.equal(len('a'), len('a'.repeat(200)));
});

test('фото: шифрование блоба и заполнение', () => {
  const data = _sodium.randombytes_buf(100_000);
  const e = c.encryptBlob(data);
  assert.equal(e.ct.length % 1, 0);
  assert.ok(e.ct.length >= 131072);
  assert.deepEqual(c.decryptBlob(e.ct, e.key, e.nonce), data);
  assert.throws(() => { const t = e.ct.slice(); t[5] ^= 1; c.decryptBlob(t, e.key, e.nonce); });
});

test('код безопасности одинаков с обеих сторон', () => {
  const t = tree();
  assert.equal(c.safetyNumber(t.alice.id.pk, t.bob.id.pk), c.safetyNumber(t.bob.id.pk, t.alice.id.pk));
  assert.match(c.safetyNumber(t.alice.id.pk, t.bob.id.pk), /^\d{5}( \d{5}){5}$/);
});

test('гибрид: обе стороны получают одинаковый ключ с одноразовым prekey и без него', () => {
  const t = tree(), k = bobKeys(t);
  const withOpk = handshake(t, k, bundleOf(t, k));
  assert.deepEqual(withOpk.x.SK, withOpk.r.SK);
  assert.equal(withOpk.x.opk, 1);
  const noOpk = handshake(t, k, bundleOf(t, k, 99)); // одноразовые кончились — запасной вариант
  assert.deepEqual(noOpk.x.SK, noOpk.r.SK);
  assert.equal(noOpk.x.opk, null);
  assert.notDeepEqual(withOpk.x.SK, noOpk.x.SK);
});

test('постквантовая часть действительно участвует: чужой ML-KEM ключ не даёт общий секрет', () => {
  const t = tree(), k = bobKeys(t);
  const { x, init } = handshake(t, k, bundleOf(t, k));
  const wrong = { ...k, pq: c.genPq(t.bob.id, 1) }; // у «Боба» другой ML-KEM ключ
  const r2 = c.x3dhRespond(t.bob.id, wrong.spk, wrong.pq, k.opks[1], t.alice.id.pk, init);
  assert.notDeepEqual(r2.SK, x.SK);
  // испорченный KEM-шифртекст тоже даёт другой ключ (неявное отклонение ML-KEM)
  const bad = c.unb64(init.ct); bad[10] ^= 1;
  const r3 = c.x3dhRespond(t.bob.id, k.spk, k.pq, k.opks[1], t.alice.id.pk, { ...init, ct: c.b64(bad) });
  assert.notDeepEqual(r3.SK, x.SK);
});

test('одноразовый prekey: без приватного ключа ответить нельзя', () => {
  const t = tree(), k = bobKeys(t);
  const { init } = handshake(t, k, bundleOf(t, k));
  assert.throws(() => c.x3dhRespond(t.bob.id, k.spk, k.pq, null, t.alice.id.pk, init), /одноразовый/);
  const other = c.genOpk(t.bob.id, 1); // другой ключ под тем же номером
  const r = c.x3dhRespond(t.bob.id, k.spk, k.pq, other, t.alice.id.pk, init);
  assert.notDeepEqual(r.SK, handshake(t, k, bundleOf(t, k)).x.SK);
});

test('набор ключей: подмена prekey, PQ-ключа или отсутствие PQ отвергаются', () => {
  const t = tree(), k = bobKeys(t);
  const good = bundleOf(t, k);
  assert.equal(c.verifyBundle(good, t.root.pk).ok, true);
  const evil = c.genIdentity();
  const subst = (f) => { const b = structuredClone(good); f(b); return c.verifyBundle(b, t.root.pk).ok; };
  assert.equal(subst((b) => { b.pq = c.genPq(t.bob.id, 1).pk; }), false);          // PQ ключ сервера
  assert.equal(subst((b) => { b.spk = c.genDH().pk; }), false);                 // классический prekey
  assert.equal(subst((b) => { b.opk.pk = c.genDH().pk; }), false);              // одноразовый
  assert.equal(subst((b) => { b.opk.id = 7; }), false);                         // номер ключа
  assert.equal(subst((b) => { delete b.pq; delete b.pqSig; }), false);          // «понижение» до классики
  assert.equal(subst((b) => { b.pqSig = c.genPq(evil, 1).sig; }), false);          // подпись чужого ключа
  assert.equal(subst((b) => { b.spkId = 2; }), false);                          // номер prekey входит в подпись
  assert.equal(subst((b) => { b.pqId = 2; }), false);
  assert.equal(subst((b) => { b.opk = null; }), true);                          // без одноразового можно
});

test('заголовки зашифрованы: в пакете нет ratchet-ключа, номеров и открытых полей', () => {
  const { a, b } = session(tree());
  const pkt = enc(a, 'привет');
  assert.deepEqual(Object.keys(pkt).sort(), ['ct', 'eh', 'nonce']);
  const wire = JSON.stringify(pkt);
  assert.ok(!wire.includes(a.DHs.pk));
  assert.equal(dec(b, pkt), 'привет');
  // ключи заголовков меняются с каждым шагом ratchet
  const hk1 = b.HKr;
  dec(a, enc(b, 'ответ'));
  const p2 = enc(a, 'ещё');
  dec(b, p2);
  assert.notEqual(b.HKr, hk1);
  // чужой заголовочный ключ ничего не открывает
  const other = session(tree());
  assert.throws(() => dec(other.b, enc(a, 'x')));
});

test('ratchet: запоздавшее сообщение старой цепочки открывается после смены ключей', () => {
  const { a, b } = session(tree());
  const x1 = enc(a, 'x1'), x2 = enc(a, 'x2');
  assert.equal(dec(b, x1), 'x1');
  assert.equal(dec(a, enc(b, 'r1')), 'r1');
  const y1 = enc(a, 'y1');            // новая цепочка после ответа Боба
  assert.equal(dec(b, y1), 'y1');     // Боб делает шаг ratchet, x2 попадает в «пропущенные»
  assert.equal(dec(b, x2), 'x2');     // и приходит позже
  assert.throws(() => dec(b, x2));    // но второй раз — нет
});

test('приглашение: короткий токен (96 байт) туда и обратно, старый формат тоже читается', () => {
  const t = tree();
  const ik = c.genIdentity();
  const str = c.encodeToken(t.root.pk, ik.sk);
  assert.ok(str.length <= 128);
  const back = c.parseToken(str);
  assert.equal(back.root, t.root.pk);
  assert.equal(back.ikSk, ik.sk);
  assert.equal(back.ik, ik.pk); // публичная часть берётся из секретного ключа
  assert.throws(() => c.parseToken(c.b64(new Uint8Array(50))));
  const legacy = c.b64(c.te.encode(JSON.stringify({ root: t.root.pk, ikSk: ik.sk, del: {} })));
  assert.equal(c.parseToken(legacy).root, t.root.pk);
});
