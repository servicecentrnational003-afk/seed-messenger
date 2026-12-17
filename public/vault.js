// Зашифрованное хранилище в IndexedDB. Ключ выводится из пароля (Argon2id) и живёт только в памяти.
export function createVault(S) {
  const te = new TextEncoder(), td = new TextDecoder();
  let key = null;
  const dbp = new Promise((resolve, reject) => {
    const r = indexedDB.open('seed-vault', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  const tx = async (mode, fn) => {
    const db = await dbp;
    return new Promise((resolve, reject) => {
      const t = db.transaction('kv', mode);
      const req = fn(t.objectStore('kv'));
      t.oncomplete = () => resolve(req?.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  };
  const rawGet = (k) => tx('readonly', (s) => s.get(k));
  const rawPut = (k, v) => tx('readwrite', (s) => s.put(v, k));
  const derive = (pass, salt) =>
    S.crypto_pwhash(32, pass, salt, S.crypto_pwhash_OPSLIMIT_INTERACTIVE * 2, S.crypto_pwhash_MEMLIMIT_INTERACTIVE, S.crypto_pwhash_ALG_ARGON2ID13);
  const seal = (u8) => {
    const n = S.randombytes_buf(24);
    const c = S.crypto_secretbox_easy(u8, n, key);
    const o = new Uint8Array(24 + c.length); o.set(n); o.set(c, 24); return o;
  };
  const unseal = (u8, k = key) => S.crypto_secretbox_open_easy(u8.slice(24), u8.slice(0, 24), k);

  return {
    exists: async () => !!(await rawGet('hdr')),
    isOpen: () => !!key,
    async create(pass) {
      const salt = S.randombytes_buf(16);
      key = derive(pass, salt);
      await rawPut('hdr', { salt });
      await rawPut('chk', seal(te.encode('seed')));
    },
    async unlock(pass) {
      const hdr = await rawGet('hdr');
      const k = derive(pass, hdr.salt);
      try { unseal(await rawGet('chk'), k); key = k; return true; } catch { return false; }
    },
    putJSON: (k, obj) => rawPut(k, seal(te.encode(JSON.stringify(obj)))),
    async getJSON(k) { const v = await rawGet(k); return v ? JSON.parse(td.decode(unseal(v))) : null; },
    putBytes: (k, u8) => rawPut(k, seal(u8)),
    async getBytes(k) { const v = await rawGet(k); return v ? unseal(v) : null; },
    async wipe() { const db = await dbp; db.close(); await new Promise((r) => { const q = indexedDB.deleteDatabase('seed-vault'); q.onsuccess = q.onerror = q.onblocked = () => r(); }); key = null; },
  };
}
