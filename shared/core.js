// Seed — криптографическое ядро. Работает и в браузере, и в Node.
// Только проверенные примитивы libsodium: Ed25519, X25519, XChaCha20-Poly1305, BLAKE2b.
// Протокол: цепочка подписанных свидетельств (дерево приглашений) + X3DH-подобное
// рукопожатие + Double Ratchet (как в Signal).

export function createCore(S) {
  const te = new TextEncoder();
  const td = new TextDecoder();
  const V = S.base64_variants.URLSAFE_NO_PADDING;
  const b64 = (u) => S.to_base64(u, V);
  const unb64 = (s) => S.from_base64(s, V);
  const cat = (...arrs) => {
    let n = 0;
    for (const a of arrs) n += a.length;
    const o = new Uint8Array(n);
    let p = 0;
    for (const a of arrs) { o.set(a, p); p += a.length; }
    return o;
  };
  const u32 = (n) => { const o = new Uint8Array(4); new DataView(o.buffer).setUint32(0, n); return o; };
  const H = (len, data, key) => S.crypto_generichash(len, data, key ?? null);

  const MAX_SKIP = 1000;
  const MAX_SKIPPED_KEPT = 2000;
  const TEXT_BLOCK = 256;
  const PHOTO_BLOCK = 65536;

  // ---------- подписи с разделением доменов ----------
  const sigMsg = (kind, parts) => te.encode('seed/v1/' + kind + '|' + parts.join('|'));
  const sign = (kind, parts, skB) => b64(S.crypto_sign_detached(sigMsg(kind, parts), unb64(skB)));
  const verify = (sig, kind, parts, pkB) => {
    try { return S.crypto_sign_verify_detached(unb64(sig), sigMsg(kind, parts), unb64(pkB)); }
    catch { return false; }
  };
  const ab = (alias) => b64(te.encode(alias));

  // ---------- ключи ----------
  function genIdentity() {
    const kp = S.crypto_sign_keypair();
    return { pk: b64(kp.publicKey), sk: b64(kp.privateKey) };
  }
  function genDH() {
    const kp = S.crypto_box_keypair();
    return { pk: b64(kp.publicKey), sk: b64(kp.privateKey) };
  }
  const dh = (skB, pkB) => S.crypto_scalarmult(unb64(skB), unb64(pkB));
  const xpk = (edPk) => S.crypto_sign_ed25519_pk_to_curve25519(unb64(edPk));
  const xsk = (edSk) => S.crypto_sign_ed25519_sk_to_curve25519(unb64(edSk));
  // n — номер prekey: при ротации старые приватные ключи ещё какое-то время хранятся, чтобы расшифровать
  // первые сообщения, которые были отправлены до смены и лежат в очереди сервера.
  function genSpk(id, n) {
    const k = genDH();
    return { id: n, ...k, sig: sign('spk', [String(n), k.pk], id.sk) };
  }

  // Постквантовый prekey (ML-KEM-768), подписанный identity-ключом.
  function genPq(id, n) {
    const kp = S.crypto_kem_mlkem768_keypair();
    const pk = b64(kp.publicKey);
    return { id: n, pk, sk: b64(kp.privateKey), sig: sign('pq', [String(n), pk], id.sk) };
  }
  // Одноразовый prekey: сервер отдаёт каждый ровно один раз.
  function genOpk(id, n) {
    const k = genDH();
    return { id: n, pk: k.pk, sk: k.sk, sig: sign('opk', [String(n), k.pk], id.sk) };
  }

  // ---------- дерево приглашений: цепочка свидетельств ----------
  function rootCert(id, alias) {
    return { root: true, pk: id.pk, alias, sig: sign('root', [id.pk, ab(alias)], id.sk) };
  }
  // Приглашающий создаёт одноразовый ключ-приглашение и подписывает ему делегирование.
  function makeDelegation(inviterId, inviterCert, slot, exp) {
    const ik = genIdentity();
    const del = {
      ik: ik.pk, issuer: inviterCert, slot, exp,
      sig: sign('invite', [ik.pk, String(slot), String(exp), inviterId.pk], inviterId.sk),
    };
    return { del, ikSk: ik.sk };
  }
  const verifyDelegation = (d) =>
    !!d && !!d.issuer && verify(d.sig, 'invite', [d.ik, String(d.slot), String(d.exp), d.issuer.pk], d.issuer.pk);
  // Приглашённый подтверждает свой ключ с помощью ключа-приглашения.
  function memberCert(token, id, alias) {
    return { pk: id.pk, alias, del: token.del, sig: sign('member', [id.pk, ab(alias), token.del.ik], token.ikSk) };
  }
  // Проверяет всю цепочку до корня. Возвращает { ok, parent, path }.
  function verifyCert(cert, rootPk, depth = 0) {
    const fail = { ok: false };
    if (!cert || typeof cert !== 'object' || depth > 16 || typeof cert.alias !== 'string') return fail;
    if (cert.root) {
      if (cert.pk !== rootPk) return fail;
      if (!verify(cert.sig, 'root', [cert.pk, ab(cert.alias)], cert.pk)) return fail;
      return { ok: true, parent: null, path: [cert.alias] };
    }
    const d = cert.del;
    if (!d || !d.issuer) return fail;
    const up = verifyCert(d.issuer, rootPk, depth + 1);
    if (!up.ok) return fail;
    if (!verifyDelegation(d)) return fail;
    if (!verify(cert.sig, 'member', [cert.pk, ab(cert.alias), d.ik], d.ik)) return fail;
    return { ok: true, parent: d.issuer.pk, path: [...up.path, cert.alias] };
  }
  // Новый формат: 32 байта ключа корня + 64 байта секретного ключа-приглашения. Цепочку подписей клиент
  // докачивает с сервера и проверяет сам, поэтому приглашение короткое и помещается в небольшой QR.
  const encodeToken = (rootPk, ikSk) => b64(cat(unb64(rootPk), unb64(ikSk)));
  function parseToken(str) {
    const u = unb64(str.trim());
    if (u[0] === 0x7b) return JSON.parse(td.decode(u)); // старый длинный формат с цепочкой внутри
    if (u.length !== 96) throw new Error('Приглашение повреждено');
    const ikSk = u.slice(32);
    return { root: b64(u.slice(0, 32)), ikSk: b64(ikSk), ik: b64(ikSk.slice(32)) };
  }

  function verifyBundle(bundle, rootPk) {
    if (!bundle || !bundle.cert || bundle.cert.pk !== bundle.pk) return { ok: false };
    const v = verifyCert(bundle.cert, rootPk);
    if (!v.ok) return v;
    if (!Number.isInteger(bundle.spkId) || !verify(bundle.spkSig, 'spk', [String(bundle.spkId), bundle.spk], bundle.pk)) return { ok: false };
    // постквантовая часть обязательна: иначе сервер мог бы «понизить» рукопожатие до классического
    if (!bundle.pq || !Number.isInteger(bundle.pqId) || !verify(bundle.pqSig, 'pq', [String(bundle.pqId), bundle.pq], bundle.pk)) return { ok: false, reason: 'pq' };
    if (bundle.opk && !verify(bundle.opk.sig, 'opk', [String(bundle.opk.id), bundle.opk.pk], bundle.pk)) return { ok: false };
    return v;
  }

  // ---------- рукопожатие: гибрид X3DH (X25519) + ML-KEM-768, как PQXDH ----------
  // SK = H( DH1 || DH2 || DH3 || [DH4 одноразового ключа] || KEM-секрет || AD || KEM-шифртекст )
  // Чтобы прочитать переписку, нужно сломать И X25519, И ML-KEM.
  const x3dhKey = H(32, te.encode('seed/x3dh+mlkem768/v2'));
  const x3dhSK = (parts, ad, ct) => H(32, cat(...parts, ad, ct), x3dhKey);

  function x3dhInit(myId, bundle) {
    const ek = genDH();
    const parts = [
      S.crypto_scalarmult(xsk(myId.sk), unb64(bundle.spk)),
      S.crypto_scalarmult(unb64(ek.sk), xpk(bundle.pk)),
      S.crypto_scalarmult(unb64(ek.sk), unb64(bundle.spk)),
    ];
    if (bundle.opk) parts.push(S.crypto_scalarmult(unb64(ek.sk), unb64(bundle.opk.pk)));
    const enc = S.crypto_kem_mlkem768_enc(unb64(bundle.pq));
    parts.push(enc.sharedSecret);
    const ad = cat(unb64(myId.pk), unb64(bundle.pk));
    return { SK: x3dhSK(parts, ad, enc.ciphertext), ek: ek.pk, ad, ct: b64(enc.ciphertext), opk: bundle.opk ? bundle.opk.id : null, spk: bundle.spkId, pq: bundle.pqId };
  }
  // init = { ek, ct, opk } из первого сообщения. myOpk — приватный одноразовый ключ (или null).
  function x3dhRespond(myId, mySpk, myPq, myOpk, theirPk, init) {
    const parts = [
      S.crypto_scalarmult(unb64(mySpk.sk), xpk(theirPk)),
      S.crypto_scalarmult(xsk(myId.sk), unb64(init.ek)),
      S.crypto_scalarmult(unb64(mySpk.sk), unb64(init.ek)),
    ];
    if (init.opk != null) {
      if (!myOpk) throw new Error('одноразовый ключ уже использован или неизвестен');
      parts.push(S.crypto_scalarmult(unb64(myOpk.sk), unb64(init.ek)));
    }
    const ct = unb64(init.ct);
    parts.push(S.crypto_kem_mlkem768_dec(ct, unb64(myPq.sk)));
    const ad = cat(unb64(theirPk), unb64(myId.pk));
    return { SK: x3dhSK(parts, ad, ct), ad };
  }

  // ---------- Double Ratchet с шифрованием заголовков (Signal, раздел 4) ----------
  // Сервер не видит ни ratchet-ключи, ни номера сообщений: заголовок зашифрован отдельным ключом цепочки.
  const kdfRK = (rk, dhOut) => {
    const o = H(64, dhOut, rk);
    return [o.slice(0, 32), o.slice(32), H(32, cat(te.encode('seed/he/next'), dhOut), rk)]; // [rk, ck, nhk]
  };
  const kdfCK = (ck) => [H(32, new Uint8Array([2]), ck), H(32, new Uint8Array([1]), ck)]; // [nextCk, mk]
  const hdrPlain = (h) => cat(unb64(h.dh), u32(h.pn), u32(h.n));
  function parseHdr(u) {
    const dv = new DataView(u.buffer, u.byteOffset, u.byteLength);
    return { dh: b64(u.slice(0, 32)), pn: dv.getUint32(32), n: dv.getUint32(36) };
  }
  function hEncrypt(hkB, h) {
    const nonce = S.randombytes_buf(24);
    return cat(nonce, S.crypto_aead_xchacha20poly1305_ietf_encrypt(hdrPlain(h), null, null, nonce, unb64(hkB)));
  }
  function hDecrypt(hkB, eh) {
    if (!hkB) return null;
    try {
      const p = S.crypto_aead_xchacha20poly1305_ietf_decrypt(null, eh.slice(24), null, eh.slice(0, 24), unb64(hkB));
      return p.length === 40 ? parseHdr(p) : null;
    } catch { return null; }
  }
  const initKeys = (SK) => ({
    rk: H(32, te.encode('seed/he/rk'), SK),
    hka: H(32, te.encode('seed/he/hka'), SK),
    nhkb: H(32, te.encode('seed/he/nhkb'), SK),
  });

  function ratchetInitSender(SK, theirSpkPk, ad) {
    const k = initKeys(SK);
    const DHs = genDH();
    const [rk, cks, nhks] = kdfRK(k.rk, dh(DHs.sk, theirSpkPk));
    return { v: 2, DHs, DHr: theirSpkPk, RK: b64(rk), CKs: b64(cks), CKr: null,
      HKs: b64(k.hka), NHKs: b64(nhks), HKr: null, NHKr: b64(k.nhkb),
      Ns: 0, Nr: 0, PN: 0, skipped: {}, ad: b64(ad) };
  }
  function ratchetInitReceiver(SK, mySpk, ad) {
    const k = initKeys(SK);
    return { v: 2, DHs: { pk: mySpk.pk, sk: mySpk.sk }, DHr: null, RK: b64(k.rk), CKs: null, CKr: null,
      HKs: null, NHKs: b64(k.nhkb), HKr: null, NHKr: b64(k.hka),
      Ns: 0, Nr: 0, PN: 0, skipped: {}, ad: b64(ad) };
  }
  function ratchetEncrypt(st, plain) {
    if (!st.CKs) throw new Error('нет цепочки отправки');
    const [nextCk, mk] = kdfCK(unb64(st.CKs));
    st.CKs = b64(nextCk);
    const eh = hEncrypt(st.HKs, { dh: st.DHs.pk, pn: st.PN, n: st.Ns });
    st.Ns += 1;
    const nonce = S.randombytes_buf(24);
    const ct = S.crypto_aead_xchacha20poly1305_ietf_encrypt(plain, cat(unb64(st.ad), eh), null, nonce, mk);
    return { eh: b64(eh), nonce: b64(nonce), ct: b64(ct) };
  }
  function skipKeys(st, until) {
    if (!st.CKr) return;
    if (until - st.Nr > MAX_SKIP) throw new Error('слишком много пропущенных сообщений');
    while (st.Nr < until) {
      const [nextCk, mk] = kdfCK(unb64(st.CKr));
      st.CKr = b64(nextCk);
      st.skipped[st.HKr + ':' + st.Nr] = b64(mk);
      st.Nr += 1;
    }
    const keys = Object.keys(st.skipped);
    for (let i = 0; i < keys.length - MAX_SKIPPED_KEPT; i++) delete st.skipped[keys[i]];
  }
  function dhRatchet(st, newDh) {
    st.PN = st.Ns; st.Ns = 0; st.Nr = 0;
    st.HKs = st.NHKs; st.HKr = st.NHKr; st.DHr = newDh;
    let [rk, ckr, nhkr] = kdfRK(unb64(st.RK), dh(st.DHs.sk, st.DHr));
    st.CKr = b64(ckr); st.NHKr = b64(nhkr);
    st.DHs = genDH();
    let cks, nhks;
    [rk, cks, nhks] = kdfRK(rk, dh(st.DHs.sk, st.DHr));
    st.RK = b64(rk); st.CKs = b64(cks); st.NHKs = b64(nhks);
  }
  // Меняет состояние только при успехе.
  function ratchetDecrypt(st0, pkt) {
    if (st0.v !== 2) throw new Error('старая версия сессии');
    const st = structuredClone(st0);
    const eh = unb64(pkt.eh);
    if (eh.length < 24 + 16 + 40) throw new Error('плохой заголовок');
    const ad = cat(unb64(st.ad), eh);
    const nonce = unb64(pkt.nonce), ct = unb64(pkt.ct);
    const open = (mk) => S.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ct, ad, nonce, mk);
    let plain = null;
    // 1) сообщение из старой цепочки, ключ которого мы сохранили
    for (const hk of new Set(Object.keys(st.skipped).map((k) => k.split(':')[0]))) {
      const h = hDecrypt(hk, eh);
      if (!h) continue;
      const key = hk + ':' + h.n;
      if (st.skipped[key]) { plain = open(unb64(st.skipped[key])); delete st.skipped[key]; break; }
    }
    // 2) обычный путь
    if (!plain) {
      let h = hDecrypt(st.HKr, eh), step = false;
      if (!h) { h = hDecrypt(st.NHKr, eh); step = !!h; }
      if (!h) throw new Error('не удалось открыть заголовок');
      if (step) { if (st.HKr) skipKeys(st, h.pn); dhRatchet(st, h.dh); }
      if (h.n < st.Nr) throw new Error('повтор сообщения');
      skipKeys(st, h.n);
      const [nextCk, mk] = kdfCK(unb64(st.CKr));
      st.CKr = b64(nextCk); st.Nr += 1;
      plain = open(mk);
    }
    for (const k of Object.keys(st0)) delete st0[k];
    Object.assign(st0, st);
    return plain;
  }

  // ---------- полезная нагрузка: заполнение до блока, чтобы скрыть длину ----------
  const padText = (u) => S.pad(u, TEXT_BLOCK);
  const unpadText = (u) => S.unpad(u, TEXT_BLOCK);
  const encodePayload = (obj) => padText(te.encode(JSON.stringify(obj)));
  const decodePayload = (u) => JSON.parse(td.decode(unpadText(u)));

  // ---------- фото: отдельный случайный ключ, шифртекст уходит на сервер ----------
  function encryptBlob(plain) {
    const key = S.randombytes_buf(32);
    const nonce = S.randombytes_buf(24);
    const ct = S.crypto_aead_xchacha20poly1305_ietf_encrypt(S.pad(plain, PHOTO_BLOCK), null, null, nonce, key);
    return { key: b64(key), nonce: b64(nonce), ct };
  }
  function decryptBlob(ct, keyB, nonceB) {
    const padded = S.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ct, null, unb64(nonceB), unb64(keyB));
    return S.unpad(padded, PHOTO_BLOCK);
  }

  // ---------- отпечатки ----------
  function safetyNumber(a, b) {
    const [x, y] = [a, b].sort();
    const h = H(30, cat(unb64(x), unb64(y), te.encode('seed/safety')));
    const groups = [];
    for (let i = 0; i < 6; i++) {
      let n = 0;
      for (let j = 0; j < 5; j++) n = (n * 256 + h[i * 5 + j]) % 100000;
      groups.push(String(n).padStart(5, '0'));
    }
    return groups.join(' ');
  }
  const fingerprint = (pk) => S.to_hex(H(8, unb64(pk))).match(/.{4}/g).join('-');
  const randomId = (n = 12) => b64(S.randombytes_buf(n));

  return {
    b64, unb64, cat, te, td, sign, verify,
    genIdentity, genDH, genSpk, genPq, genOpk,
    rootCert, makeDelegation, verifyDelegation, memberCert, verifyCert, verifyBundle, encodeToken, parseToken,
    x3dhInit, x3dhRespond,
    ratchetInitSender, ratchetInitReceiver, ratchetEncrypt, ratchetDecrypt,
    encodePayload, decodePayload, encryptBlob, decryptBlob,
    safetyNumber, fingerprint, randomId,
  };
}
