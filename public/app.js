import sodium from '/vendor/libsodium-wrappers.mjs';
import { SeedClient } from '/shared/client.js';
import { createVault } from '/vault.js';
import qrcode from '/vendor/qrcode.mjs';
import { qrModules } from '/shared/qr.js';

const $app = document.getElementById('app');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Внутри Android-приложения страница лежит в самом приложении (свой «сервер» у неё не один) — адрес задаёт пользователь.
const IN_APP = location.hostname === 'appassets.androidplatform.net';

// ---------- DOM-помощники (пользовательский текст только через textContent) ----------
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const k of kids.flat()) el.append(k instanceof Node ? k : document.createTextNode(k ?? ''));
  return el;
}
const svg = (inner) => { const t = document.createElement('template'); t.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`; return t.content.firstChild; };
const ICON = {
  send: () => svg('<path d="M5 12l14-7-5 14-2.5-5.5L5 12z" fill="currentColor"/>'),
  image: () => svg('<rect x="3.5" y="4.5" width="17" height="15" rx="3"/><circle cx="9" cy="10" r="1.6"/><path d="M4 17l5-4.5 4 3 3-2.5 4 3.5"/>'),
  back: () => svg('<path d="M15 5l-7 7 7 7"/>'),
  shield: () => svg('<path d="M12 3l7 3v5.5c0 4.5-3 8-7 9.5-4-1.5-7-5-7-9.5V6l7-3z"/><path d="M9 12l2.2 2.2L15.5 10"/>'),
  plus: () => svg('<path d="M12 5v14M5 12h14"/>'),
  tree: () => svg('<circle cx="12" cy="5" r="2.2"/><circle cx="6" cy="18" r="2.2"/><circle cx="18" cy="18" r="2.2"/><path d="M12 7.2v4.3M12 11.5c-3 0-6 1-6 4.3M12 11.5c3 0 6 1 6 4.3"/>'),
  lock: () => svg('<rect x="5" y="10.5" width="14" height="9.5" rx="2.5"/><path d="M8 10.5V8a4 4 0 018 0v2.5"/>'),
  bell: () => svg('<path d="M6 17h12l-1.5-2V10.5a4.5 4.5 0 00-9 0V15L6 17z"/><path d="M10 20a2 2 0 004 0"/>'),
  seed: () => svg('<path d="M12 3c4 3 6 7 5 11-1 3-3 5-5 5s-4-2-5-5c-1-4 1-8 5-11z"/><path d="M12 8v11"/>'),
};
const BRAND_SVG = '<svg viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#1a251f"/><path d="M32 12c10 7 15 16 12 26-2 8-8 14-12 14S22 46 20 38c-3-10 2-19 12-26z" fill="#a6e86a"/><path d="M32 22v26" stroke="#0d1310" stroke-width="3" stroke-linecap="round"/></svg>';
const brand = () => { const d = h('div', { class: 'brand' }); d.innerHTML = BRAND_SVG; d.append(h('div', {}, h('h1', {}, 'Seed'), h('span', {}, 'только текст и фото · сквозное шифрование'))); return d; };

// QR из матрицы модулей, без innerHTML. Белая подложка и тихая зона нужны, чтобы код читался на тёмной теме.
function qrNode(text) {
  const { size, rows } = qrModules(qrcode, text);
  const NS = 'http://www.w3.org/2000/svg', q = 4, dim = size + q * 2;
  const el = document.createElementNS(NS, 'svg');
  el.setAttribute('viewBox', `0 0 ${dim} ${dim}`);
  el.setAttribute('class', 'qr'); el.setAttribute('role', 'img'); el.setAttribute('aria-label', 'QR-код приглашения');
  el.setAttribute('shape-rendering', 'crispEdges');
  let d = '';
  rows.forEach((row, y) => row.forEach((on, x) => { if (on) d += `M${x + q} ${y + q}h1v1h-1z`; }));
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', d); path.setAttribute('fill', '#000');
  el.append(path);
  return el;
}

function toast(text, ms = 3500) {
  const t = h('div', { class: 'toast', role: 'status' }, text);
  document.body.append(t);
  setTimeout(() => t.remove(), ms);
}
const hue = (s) => { let x = 0; for (let i = 0; i < s.length; i++) x = (x * 31 + s.charCodeAt(i)) % 360; return x; };
const avatar = (pk, alias) => h('div', { class: 'avatar', style: `background:hsl(${hue(pk)} 55% 62%)`, 'aria-hidden': 'true' }, [...alias][0]?.toUpperCase() ?? '?');
const fmtTime = (ts) => new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
const fmtDay = (ts) => new Date(ts).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
const SAFE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

// ---------- глобальное состояние ----------
let vault, client, current = null, reconnecting = false, stopped = false, online = false;
const photoUrls = new Map();
let saveTimer = null;

async function boot() {
  await sodium.ready;
  vault = createVault(sodium);
  const info = IN_APP ? { bootstrapped: true } : await fetch('/api/state').then((r) => r.json()).catch(() => null);
  if (!info) return fatal('Нет связи с сервером', 'Проверьте подключение и обновите страницу.');
  if (await vault.exists()) renderUnlock();
  else renderWelcome(info);
}

// ---------- вход ----------
function passFields() {
  return [
    h('div', { class: 'field' }, h('label', { for: 'pw1' }, 'Пароль для этого устройства'), h('input', { id: 'pw1', type: 'password', autocomplete: 'new-password', minlength: 8, required: true })),
    h('div', { class: 'field' }, h('label', { for: 'pw2' }, 'Повторите пароль'), h('input', { id: 'pw2', type: 'password', autocomplete: 'new-password', minlength: 8, required: true })),
    h('p', { class: 'hint' }, 'Пароль защищает ключи и фото на устройстве. Он никуда не отправляется, и восстановить его нельзя.'),
  ];
}
// ---- адрес сервера и сканер QR ----
function normalizeServer(raw) {
  let t = raw.trim().replace(/\/+$/, '');
  if (!t) throw new Error('Укажите адрес сервера');
  if (!/^https?:\/\//i.test(t)) t = (/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?$/.test(t) ? 'http://' : 'https://') + t;
  try { return new URL(t).origin; } catch { throw new Error('Адрес сервера выглядит неверно'); }
}
function resolveBase(inviteText, serverField) {
  if (!IN_APP) return location.origin;
  const t = inviteText.trim();
  if (/^https?:\/\//i.test(t)) { try { return new URL(t).origin; } catch { /* упадёт ниже */ } }
  return normalizeServer(serverField);
}
const canScan = () => !!navigator.mediaDevices?.getUserMedia;
function loadJsQR() {
  if (window.jsQR) return Promise.resolve();
  return new Promise((res, rej) => { const s = document.createElement('script'); s.src = '/vendor/jsqr.js'; s.onload = res; s.onerror = () => rej(new Error('Не загрузился сканер')); document.head.append(s); });
}
// Сканер QR внутри приложения: камера телефона по умолчанию открыла бы ссылку в браузере, а не в Seed.
async function scanQr() {
  try { await loadJsQR(); } catch (e) { toast(e.message); return null; }
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false }); }
  catch { toast('Нет доступа к камере'); return null; }
  return new Promise((resolve) => {
    const video = h('video', { playsinline: true, muted: true, autoplay: true });
    video.srcObject = stream;
    const hintEl = h('p', { class: 'hint' }, 'Наведите камеру на QR приглашения');
    const cancel = h('button', { class: 'btn', type: 'button' }, 'Отмена');
    const box = h('div', { class: 'scanner' }, video, hintEl, cancel);
    document.body.append(box);
    const cv = document.createElement('canvas'), ctx = cv.getContext('2d', { willReadFrequently: true });
    let stop = false;
    const done = (v) => { stop = true; stream.getTracks().forEach((t) => t.stop()); box.remove(); resolve(v); };
    cancel.addEventListener('click', () => done(null));
    const tick = () => {
      if (stop) return;
      if (video.readyState >= 2 && video.videoWidth) {
        const k = Math.min(1, 640 / video.videoWidth);
        cv.width = Math.round(video.videoWidth * k); cv.height = Math.round(video.videoHeight * k);
        ctx.drawImage(video, 0, 0, cv.width, cv.height);
        const code = window.jsQR(ctx.getImageData(0, 0, cv.width, cv.height).data, cv.width, cv.height, { inversionAttempts: 'dontInvert' });
        if (code?.data?.includes('#join=')) return done(code.data);
        if (code?.data) hintEl.textContent = 'Это не приглашение Seed';
      }
      requestAnimationFrame(tick);
    };
    video.addEventListener('loadeddata', () => requestAnimationFrame(tick), { once: true });
  });
}

function renderWelcome(info) {
  const joinHash = location.hash.startsWith('#join=') ? location.href.split('#join=')[1] : '';
  let mode = !info.bootstrapped && !joinHash ? 'root' : 'join';
  const err = h('p', { class: 'err', role: 'alert' });
  const form = h('form', { class: 'form' });
  const tabs = h('div', { class: 'tabs', role: 'tablist' });
  const draw = () => {
    tabs.replaceChildren(
      h('button', { type: 'button', role: 'tab', 'aria-selected': mode === 'join', onclick: () => { mode = 'join'; draw(); } }, 'По приглашению'),
      h('button', { type: 'button', role: 'tab', 'aria-selected': mode === 'root', onclick: () => { mode = 'root'; draw(); } }, 'Я — корень'),
    );
    const first = mode === 'join'
      ? h('div', { class: 'field' }, h('label', { for: 'inv' }, 'Приглашение (ссылка или код)'), h('textarea', { id: 'inv', rows: 3, required: true, spellcheck: false }, joinHash))
      : h('div', { class: 'field' }, h('label', { for: 'code' }, 'Код создания (его печатает сервер при первом запуске)'), h('input', { id: 'code', required: true, autocomplete: 'off', spellcheck: false }));
    const scan = mode === 'join' && canScan()
      ? h('button', { type: 'button', class: 'btn small', onclick: async () => { const t = await scanQr(); if (t) { form.querySelector('#inv').value = t; err.textContent = ''; } } }, 'Сканировать QR')
      : null;
    const srv = IN_APP
      ? h('div', { class: 'field' }, h('label', { for: 'srv' }, mode === 'join' ? 'Адрес сервера (если его нет в ссылке)' : 'Адрес сервера'),
          h('input', { id: 'srv', placeholder: 'https://seed.example.org', inputmode: 'url', autocomplete: 'off', spellcheck: false }),
          h('p', { class: 'hint' }, 'Сообщения шифруются на устройстве при любом адресе. Но если сервер по http (например, в домашней сети), адрес и время сообщений видны в сети.'))
      : null;
    form.replaceChildren(...[
      first, scan, srv,
      h('div', { class: 'field' }, h('label', { for: 'alias' }, 'Ваше имя в дереве'), h('input', { id: 'alias', required: true, minlength: 2, maxlength: 24, autocomplete: 'off' })),
      ...passFields(),
      err,
      h('button', { class: 'btn primary', type: 'submit', id: 'go' }, mode === 'join' ? 'Войти в дерево' : 'Создать корень'),
    ].filter(Boolean));
  };
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    const v = (id) => form.querySelector('#' + id)?.value ?? '';
    if (v('pw1') !== v('pw2')) return (err.textContent = 'Пароли не совпадают');
    let base;
    try { base = resolveBase(mode === 'join' ? v('inv') : '', v('srv')); } catch (e0) { return (err.textContent = e0.message); }
    const btn = form.querySelector('#go'); btn.disabled = true; btn.textContent = 'Создаём ключи…';
    try {
      await vault.create(v('pw1'));
      let st;
      try {
        st = mode === 'join'
          ? await SeedClient.join(sodium, base, v('inv'), v('alias').trim())
          : await SeedClient.createRoot(sodium, base, v('alias').trim(), v('code').trim());
      } catch (e2) { await vault.wipe(); vault = createVault(sodium); throw e2; }
      await vault.putJSON('state', st);
      history.replaceState(null, '', location.pathname); // ключ приглашения не должен остаться в адресной строке
      await startApp(st);
    } catch (e2) {
      err.textContent = e2.message || 'Не получилось';
      btn.disabled = false; btn.textContent = mode === 'join' ? 'Войти в дерево' : 'Создать корень';
    }
  });
  draw();
  $app.replaceChildren(h('div', { class: 'welcome' }, h('div', { class: 'card' }, brand(), h('p', { class: 'hint' }, 'Вход только по приглашению. Каждый участник получает ссылку от того, кто его пригласил, а в начале дерева стоит корень.'), tabs, form)));
}

function renderUnlock() {
  const err = h('p', { class: 'err', role: 'alert' });
  let wipeArmed = false;
  const wipeBtn = h('button', { class: 'btn small danger', type: 'button', onclick: async () => {
    if (!wipeArmed) { wipeArmed = true; wipeBtn.textContent = 'Точно удалить ключи и чаты?'; return; }
    await vault.wipe(); location.reload();
  } }, 'Забыли пароль? Удалить данные');
  const form = h('form', { class: 'form', onsubmit: async (e) => {
    e.preventDefault(); err.textContent = '';
    const btn = form.querySelector('button[type=submit]'); btn.disabled = true; btn.textContent = 'Проверяем…';
    const ok = await vault.unlock(form.querySelector('#pw').value);
    if (!ok) { err.textContent = 'Неверный пароль'; btn.disabled = false; btn.textContent = 'Открыть'; return; }
    const st = await vault.getJSON('state');
    if (!st) { await vault.wipe(); location.reload(); return; }
    history.replaceState(null, '', location.pathname);
    await startApp(st);
  } },
  h('div', { class: 'field' }, h('label', { for: 'pw' }, 'Пароль'), h('input', { id: 'pw', type: 'password', autocomplete: 'current-password', required: true, autofocus: true })),
  err, h('button', { class: 'btn primary', type: 'submit' }, 'Открыть'), wipeBtn);
  const note = location.hash.startsWith('#join=') ? h('p', { class: 'hint' }, 'В этом браузере уже есть аккаунт Seed. Чтобы вступить по приглашению, откройте ссылку в другом браузере или профиле.') : null;
  $app.replaceChildren(h('div', { class: 'welcome' }, h('div', { class: 'card' }, brand(), note, form)));
  setTimeout(() => form.querySelector('#pw')?.focus(), 50);
}

function fatal(title, text, wipe = false) {
  stopped = true;
  $app.replaceChildren(h('div', { class: 'welcome' }, h('div', { class: 'card' }, brand(), h('h2', {}, title), h('p', { class: 'hint' }, text),
    wipe ? h('button', { class: 'btn danger', onclick: async () => { await vault.wipe(); location.reload(); } }, 'Удалить данные и начать заново') : null)));
}

// ---------- приложение ----------
async function flush() { clearTimeout(saveTimer); saveTimer = null; if (client) await vault.putJSON('state', client.s); }
function scheduleSave() { clearTimeout(saveTimer); saveTimer = setTimeout(flush, 300); }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });

async function startApp(state) {
  client = new SeedClient(sodium, state, {
    savePhoto: (id, bytes) => vault.putBytes('p:' + id, bytes),
    loadPhoto: (id) => vault.getBytes('p:' + id),
    onChange: scheduleSave,
    persist: flush,
    onEvent,
  });
  renderShell();
  goOnline();
}

function onEvent(ev) {
  if (ev.t === 'offline') {
    online = false; renderMe();
    if (ev.code === 4000) return fatal('Открыто в другой вкладке', 'Seed работает только в одном окне: два окна разрушили бы шифрование. Закройте лишнее и обновите страницу.');
    if (ev.code === 4003) return fatal('Вас исключили из дерева', 'Пригласивший вас или корень закрыл вам доступ. Ключи на этом устройстве больше не действуют.', true);
    if (!stopped && !reconnecting) goOnline();
  } else if (ev.t === 'online') { online = true; renderMe(); renderContacts(); }
  else if (ev.t === 'dir') { renderContacts(); if (current) renderChat(); }
  else if (ev.t === 'msg') {
    renderContacts(); notifyNew(ev.from);
    if (current === ev.from) { markSeen(); renderChat(); }
    else if (document.visibilityState !== 'visible') updateTitle();
    updateTitle();
  }
}

async function goOnline() {
  reconnecting = true;
  let delay = 800;
  while (!stopped) {
    try {
      await client.connect();
      reconnecting = false;
      client.refreshInvites().catch(() => {});
      client.retryPhotos().then(() => current && renderChat()).catch(() => {});
      return;
    } catch (e) {
      if (e.code === 'banned') { reconnecting = false; return fatal('Вас исключили из дерева', 'Ключи на этом устройстве больше не действуют.', true); }
      if (e.code === 'unknown') { reconnecting = false; return fatal('Сервер вас не знает', 'Возможно, данные сервера были сброшены.', true); }
      online = false; renderMe();
      await sleep(delay); delay = Math.min(delay * 1.7, 15000);
    }
  }
  reconnecting = false;
}

// Локальные уведомления, когда вкладка в фоне. В тексте нет содержимого: оно не должно светиться на экране блокировки.
// Настоящий push при закрытой вкладке требует service worker и внешнего push-сервиса, поэтому здесь его нет.
function notifyButton() {
  if (!('Notification' in window)) return null;
  const on = Notification.permission === 'granted';
  return h('button', { class: 'icon-btn', 'aria-label': on ? 'Уведомления включены' : 'Включить уведомления', title: on ? 'Уведомления включены' : 'Включить уведомления',
    style: on ? 'color:var(--seed)' : '', onclick: async () => {
      if (Notification.permission === 'denied') return toast('Уведомления запрещены в настройках браузера');
      if (!on) await Notification.requestPermission();
      renderMe();
    } }, ICON.bell());
}
function notifyNew(pk) {
  if (!('Notification' in window) || Notification.permission !== 'granted' || document.visibilityState === 'visible') return;
  try { new Notification('Seed', { body: `Новое сообщение от ${client.aliasOf(pk)}`, tag: 'seed-' + pk, silent: false }); } catch { /* нет прав */ }
}
function lastTs(pk) { const l = client.chat(pk); return l.length ? l[l.length - 1].ts : 0; }
function unread(pk) { const seen = client.s.seen[pk] ?? 0; return client.chat(pk).filter((m) => m.dir === 'in' && m.t !== 'sys' && m.ts > seen).length; }
function markSeen() { if (!current) return; const t = lastTs(current); if ((client.s.seen[current] ?? 0) < t) { client.s.seen[current] = t; scheduleSave(); } updateTitle(); }
function updateTitle() { const n = client.contacts().reduce((a, m) => a + unread(m.pk), 0); document.title = (n ? `(${n}) ` : '') + 'Seed'; }

let el = {};
function renderShell() {
  el.me = h('div', { class: 'me' });
  el.list = h('div', { class: 'list', role: 'list', 'aria-label': 'Участники' });
  el.banner = h('div', { class: 'banner hidden', role: 'status' }, 'Нет соединения, переподключаемся…');
  const foot = h('div', { class: 'side-foot' },
    h('button', { class: 'btn small', onclick: openInvites }, 'Пригласить'),
    h('button', { class: 'btn small', onclick: openTree }, client.isRoot() ? 'Дерево' : 'Моя ветка'),
    h('button', { class: 'btn small', onclick: () => { flush().then(() => location.reload()); }, title: 'Закрыть и заблокировать хранилище' }, 'Заблокировать'),
  );
  el.side = h('aside', { class: 'side' }, el.me, el.list, foot);
  el.main = h('main', { class: 'main' });
  el.shell = h('div', { class: 'shell' }, el.side, el.main);
  $app.replaceChildren(el.banner, el.shell);
  renderMe(); renderContacts(); renderChat();
}

function renderMe() {
  if (!el.me) return;
  el.banner.classList.toggle('hidden', online);
  el.me.replaceChildren(
    avatar(client.s.id.pk, client.s.alias),
    h('div', { class: 'who' }, h('b', {}, client.s.alias), h('small', {}, h('span', { class: 'dot' + (online ? ' on' : '') }), online ? (client.isRoot() ? 'корень дерева' : 'в сети') : 'нет связи')),
    notifyButton(),
  );
}

function preview(m) { if (!m) return 'Начните разговор'; if (m.t === 'photo') return (m.dir === 'out' ? 'Вы: ' : '') + 'Фото'; if (m.t === 'sys') return m.text; return (m.dir === 'out' ? 'Вы: ' : '') + m.text; }
function renderContacts() {
  if (!el.list) return;
  const cs = client.contacts().sort((a, b) => lastTs(b.pk) - lastTs(a.pk) || a.alias.localeCompare(b.alias, 'ru'));
  if (!cs.length) {
    el.list.replaceChildren(h('div', { class: 'empty' }, client.isRoot() ? 'Пока никого нет. Создайте первое приглашение и передайте ссылку лично.' : 'Здесь появятся участники дерева.'));
    return;
  }
  el.list.replaceChildren(...cs.map((m) => {
    const n = unread(m.pk);
    const list = client.chat(m.pk);
    return h('button', { class: 'contact', role: 'listitem', 'aria-current': current === m.pk, onclick: () => openChat(m.pk) },
      avatar(m.pk, m.alias),
      h('div', { class: 'meta' }, h('b', {}, m.alias), h('small', {}, preview(list[list.length - 1]))),
      n ? h('span', { class: 'badge', 'aria-label': `${n} новых` }, String(n)) : null);
  }));
  updateTitle();
}

function openChat(pk) {
  current = pk;
  el.shell.classList.add('chatting');
  markSeen(); renderContacts(); renderChat(true);
  setTimeout(() => el.input?.focus(), 30);
}

async function photoNode(m) {
  const ph = m.photo;
  const box = h('div');
  const show = async () => {
    let url = photoUrls.get(ph.id);
    if (!url) {
      const bytes = await client.getPhoto(ph.id);
      if (!bytes) return false;
      url = URL.createObjectURL(new Blob([bytes], { type: SAFE_MIME.has(ph.mime) ? ph.mime : 'image/jpeg' }));
      photoUrls.set(ph.id, url);
    }
    const img = h('img', { src: url, alt: 'Фото', width: ph.w || undefined, height: ph.h || undefined, onclick: () => lightbox(url) });
    box.replaceChildren(img);
    return true;
  };
  if (ph.ready) show().then((ok) => { if (!ok) box.replaceChildren(h('div', { class: 'ph-wait' }, 'Фото недоступно')); });
  else box.replaceChildren(h('div', { class: 'ph-wait' }, 'Загружаем фото…'));
  return box;
}
function lightbox(url) {
  const lb = h('div', { class: 'lightbox', onclick: () => lb.remove(), role: 'dialog', 'aria-label': 'Фото' }, h('img', { src: url, alt: 'Фото' }));
  document.body.append(lb);
  const esc = (e) => { if (e.key === 'Escape') { lb.remove(); document.removeEventListener('keydown', esc); } };
  document.addEventListener('keydown', esc);
}

function renderChat(forceBottom = false) {
  if (!el.main) return;
  if (!current || !client.member(current)) {
    el.main.replaceChildren(h('div', { class: 'placeholder' }, h('div', {}, ICON.seed(), h('h2', {}, 'Выберите собеседника'), h('p', {}, 'Всё, что вы пишете, шифруется на устройстве. Сервер хранит только шифртекст.'))));
    return;
  }
  const m = client.member(current);
  const peer = client.s.peers[current];
  const verified = !!client.s.verified[current];
  const prev = el.msgs;
  const nearBottom = !prev || forceBottom || prev.scrollHeight - prev.scrollTop - prev.clientHeight < 120;

  const head = h('div', { class: 'chat-head' },
    h('button', { class: 'icon-btn back', 'aria-label': 'Назад', onclick: () => { current = null; el.shell.classList.remove('chatting'); renderContacts(); renderChat(); } }, ICON.back()),
    avatar(current, m.alias),
    h('div', { class: 't' }, h('b', {}, m.alias), h('small', {}, m.status === 'banned' ? 'исключён из дерева' : peer?.path ? peer.path.join(' › ') : 'ключи проверятся при первом сообщении')),
    h('button', { class: 'icon-btn', 'aria-label': 'Проверить код безопасности', title: verified ? 'Ключи сверены' : 'Сверить ключи', style: verified ? 'color:var(--seed)' : '', onclick: () => openVerify(current) }, ICON.shield()),
  );

  const msgs = h('div', { class: 'msgs', role: 'log', 'aria-label': 'Сообщения' });
  const list = client.chat(current);
  let day = '';
  if (!list.length) msgs.append(h('div', { class: 'empty' }, `Это начало вашего разговора с ${m.alias}. Сообщения шифруются на устройстве.`));
  for (const msg of list) {
    const d = fmtDay(msg.ts);
    if (d !== day) { day = d; msgs.append(h('div', { class: 'day' }, d)); }
    if (msg.t === 'sys') { msgs.append(h('div', { class: 'msg sys' }, msg.text)); continue; }
    const bubble = h('div', { class: `msg ${msg.dir}${msg.t === 'photo' ? ' photo' : ''}` });
    if (msg.t === 'photo') photoNode(msg).then((n) => bubble.prepend(n));
    else bubble.append(msg.text);
    bubble.append(h('time', { datetime: new Date(msg.ts).toISOString() }, fmtTime(msg.ts)));
    msgs.append(bubble);
  }

  let composer;
  if (m.status === 'banned') {
    composer = h('div', { class: 'composer' }, h('p', { class: 'hint' }, 'Этот участник исключён. Писать ему нельзя.'));
    el.input = null;
  } else {
    const keepText = el.input?.value ?? '';
    const input = h('textarea', { rows: 1, placeholder: 'Сообщение', 'aria-label': 'Сообщение', maxlength: 4000 });
    input.value = prev && el.chatFor === current ? keepText : '';
    el.input = input;
    const sendBtn = h('button', { class: 'send', 'aria-label': 'Отправить', type: 'button' }, ICON.send());
    const file = h('input', { type: 'file', accept: 'image/*', multiple: true, class: 'hidden', onchange: async () => { const fs = [...file.files]; file.value = ''; for (const f of fs) await sendImage(f); } });
    const grow = () => { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 140) + 'px'; };
    const doSend = async () => {
      const text = input.value.trim(); if (!text) return;
      const to = current; input.value = ''; grow();
      try { await client.sendText(to, text); renderContacts(); if (current === to) renderChat(true); }
      catch (e) { toast(e.message); if (current === to && !input.value) { input.value = text; grow(); } }
    };
    input.addEventListener('input', grow);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); doSend(); } });
    input.addEventListener('paste', (e) => { const f = [...(e.clipboardData?.files ?? [])].find((x) => x.type.startsWith('image/')); if (f) { e.preventDefault(); sendImage(f); } });
    sendBtn.addEventListener('click', doSend);
    composer = h('div', { class: 'composer' }, h('button', { class: 'icon-btn', 'aria-label': 'Отправить фото', title: 'Отправить фото', onclick: () => file.click() }, ICON.image()), file, input, sendBtn);
  }
  el.msgs = msgs; el.chatFor = current;
  el.main.replaceChildren(head, msgs, composer);
  if (nearBottom) msgs.scrollTop = msgs.scrollHeight;
  // фото подгружаются асинхронно: после загрузки прокручиваем вниз, если были внизу
  if (nearBottom) setTimeout(() => { msgs.scrollTop = msgs.scrollHeight; }, 80);
}

// Перекодируем через canvas: это вырезает все метаданные (GPS, модель камеры, время съёмки).
async function prepareImage(file) {
  if (!file.type.startsWith('image/')) throw new Error('Это не изображение');
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * k)), hh = Math.max(1, Math.round(bmp.height * k));
  const cv = document.createElement('canvas'); cv.width = w; cv.height = hh;
  const ctx = cv.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, hh); ctx.drawImage(bmp, 0, 0, w, hh);
  bmp.close?.();
  const blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', 0.85));
  if (!blob) throw new Error('Не удалось обработать фото');
  return { bytes: new Uint8Array(await blob.arrayBuffer()), w, h: hh, mime: 'image/jpeg' };
}
async function sendImage(file) {
  const to = current;
  try {
    toast('Подготовка фото: убираем метаданные…', 1800);
    const p = await prepareImage(file);
    await client.sendPhoto(to, p.bytes, p);
    renderContacts(); if (current === to) renderChat(true);
  } catch (e) { toast(e.message || 'Не удалось отправить фото'); }
}

// ---------- диалоги ----------
function dialog(content) {
  const d = h('dialog', {}, h('div', { class: 'dlg' }, ...content));
  d.addEventListener('close', () => d.remove());
  d.addEventListener('click', (e) => { if (e.target === d) d.close(); });
  document.body.append(d); d.showModal();
  return d;
}

function openVerify(pk) {
  const m = client.member(pk);
  const v = !!client.s.verified[pk];
  const d = dialog([
    h('h2', {}, `Код безопасности с ${m.alias}`),
    h('div', { class: 'safety', 'aria-label': 'Код безопасности' }, client.safety(pk)),
    h('p', { class: 'hint' }, `Сравните этот код с кодом у ${m.alias} лично или по другому каналу. Если коды совпадают, никто не подменил ключи. Участники дерева и так подтверждены цепочкой приглашений, а эта сверка защищает ещё и от взлома сервера.`),
    h('p', { class: 'hint' }, `Отпечаток ключа: ${client.c.fingerprint(pk)}`),
    h('div', { class: 'dlg-actions' },
      h('button', { class: 'btn', onclick: () => d.close() }, 'Закрыть'),
      h('button', { class: 'btn primary', onclick: () => { if (v) delete client.s.verified[pk]; else client.s.verified[pk] = true; scheduleSave(); d.close(); renderChat(); } }, v ? 'Снять отметку' : 'Коды совпадают')),
  ]);
}

async function openInvites() {
  const body = h('div', { style: 'display:grid;gap:12px' });
  const left = h('p', { class: 'hint' });
  const d = dialog([
    h('h2', {}, 'Приглашения'), left, body,
    h('p', { class: 'hint' }, 'Ссылка одноразовая и действует 7 дней. Передавайте её лично: кто откроет её первым, тот и войдёт в дерево под вашим именем.'),
    h('div', { class: 'dlg-actions' }, h('button', { class: 'btn', onclick: () => d.close() }, 'Закрыть'), h('button', { class: 'btn primary', id: 'mk' }, 'Создать приглашение')),
  ]);
  const draw = () => {
    left.textContent = client.left == null ? '' : `Осталось приглашений: ${client.left} из ${client.limit ?? 10}`;
    d.querySelector('#mk').disabled = client.left === 0;
    const items = Object.entries(client.s.invites).sort((a, b) => b[1].created - a[1].created);
    if (!items.length) { body.replaceChildren(h('div', { class: 'empty' }, 'Пока нет приглашений.')); return; }
    body.replaceChildren(...items.map(([ik, inv]) => {
      const link = `${client.s.base}/#join=${inv.token}`;
      const label = { pending: 'ждёт', used: inv.usedBy ? `вошёл(а): ${inv.usedBy}` : 'использовано', cancelled: 'отозвано', expired: 'истекло' }[inv.state] ?? inv.state;
      return h('div', { class: 'invite' },
        h('div', { class: 'row' }, h('span', { class: `state ${inv.state}` }, label), h('small', { class: 'hint' }, 'до ' + fmtDay(inv.exp))),
        inv.state === 'pending' ? [h('div', { class: 'qr-row' }, qrNode(link), h('p', { class: 'hint' }, 'Покажите QR на экране: человек наведёт камеру телефона и перейдёт по ссылке. Или скопируйте ссылку.')), h('code', {}, link), h('div', { class: 'row' },
          h('button', { class: 'btn small primary', onclick: async () => { try { await navigator.clipboard.writeText(link); toast('Ссылка скопирована'); } catch { toast('Скопируйте ссылку вручную'); } } }, 'Скопировать ссылку'),
          h('button', { class: 'btn small danger', onclick: async () => { try { await client.cancelInvite(ik); draw(); } catch (e) { toast(e.message); } } }, 'Отозвать'))] : null);
    }));
  };
  d.querySelector('#mk').addEventListener('click', async () => {
    try { await client.createInvite(); draw(); } catch (e) { toast(e.message); }
  });
  draw();
  client.refreshInvites().then(draw).catch(() => {});
}

function openTree() {
  const me = client.s.id.pk, root = client.s.rootPk;
  const nodeRow = (m) => {
    const canBan = m.status === 'active' && m.pk !== root && m.pk !== me && (client.isRoot() || m.parent === me);
    let armed = false;
    const ban = canBan ? h('button', { class: 'btn small danger', onclick: async (e) => {
      if (!armed) { armed = true; e.target.textContent = 'Точно исключить?'; setTimeout(() => { armed = false; e.target.textContent = 'Исключить'; }, 4000); return; }
      try { await client.ban(m.pk); toast(`${m.alias} исключён(а)`); d.close(); } catch (er) { toast(er.message); }
    } }, 'Исключить') : null;
    return h('div', { class: 'n' }, avatar(m.pk, m.alias), h('span', { class: m.status === 'banned' ? 'banned' : '' }, m.alias + (m.pk === me ? ' (вы)' : '')), ban);
  };
  const build = (pk) => {
    const m = client.member(pk);
    const kids = client.members.filter((x) => x.parent === pk);
    return h('div', {}, nodeRow(m), kids.length ? h('div', { class: 'kids' }, kids.map((k) => build(k.pk))) : null);
  };
  let content;
  if (client.isRoot()) content = [h('div', { class: 'tree' }, build(root)), h('p', { class: 'hint' }, 'Исключённый участник теряет доступ, а его приглашённые переходят к его родителю.')];
  else {
    const mine = client.member(me);
    const parent = mine?.parent ? client.member(mine.parent) : null;
    const kids = client.members.filter((x) => x.parent === me);
    content = [
      h('div', { class: 'tree' },
        parent ? h('p', { class: 'hint' }, 'Вас пригласил(а):') : null, parent ? nodeRow(parent) : null,
        h('p', { class: 'hint', style: 'margin-top:10px' }, kids.length ? 'Вы пригласили:' : 'Вы пока никого не приглашали.'), kids.map((k) => nodeRow(k))),
      h('p', { class: 'hint' }, 'Остальное дерево видит только корень, поэтому вы видите свою ветку.'),
    ];
  }
  const d = dialog([h('h2', {}, client.isRoot() ? 'Дерево приглашений' : 'Моя ветка'), ...content, h('div', { class: 'dlg-actions' }, h('button', { class: 'btn', onclick: () => d.close() }, 'Закрыть'))]);
}

// Кнопка «Назад» в Android-приложении: закрыть окно или чат; false — выйти из приложения.
window.__seedBack = () => {
  const lb = document.querySelector('.lightbox'); if (lb) { lb.remove(); return true; }
  const sc = document.querySelector('.scanner button'); if (sc) { sc.click(); return true; }
  const d = document.querySelector('dialog[open]'); if (d) { d.close(); return true; }
  if (current && el.shell?.classList.contains('chatting')) { current = null; el.shell.classList.remove('chatting'); renderContacts(); renderChat(); return true; }
  return false;
};

boot().catch((e) => { console.error(e); fatal('Не удалось запустить Seed', String(e.message || e)); });
