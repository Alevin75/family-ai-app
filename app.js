import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { SUPABASE_URL, SUPABASE_ANON_KEY, MEMBERS } from './config.js?v=10';

const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: false,
    // iOS Safari: штатный Web Locks API (navigator.locks) иногда «зависает»,
    // и signInWithPassword никогда не завершается. Простой запуск без блокировок
    // надёжнее на телефоне.
    lock: async (_name, _acquireTimeout, fn) => fn(),
  },
});
const $ = (s) => document.querySelector(s);
const MEDIA_BUCKET = 'chat-media';

const authView = $('#auth-view');
const appView = $('#app-view');
const authForm = $('#auth-form');
const authMsg = $('#auth-msg');
const btnSubmit = $('#btn-submit');
const whoList = $('#who-list');
const btnManual = $('#btn-manual');
const btnPick = $('#btn-pick');
const chatListEl = $('#chat-list');
const messagesEl = $('#messages');
const chatTitleEl = $('#chat-title');
const meNameEl = $('#me-name');
const composer = $('#composer');
const msgInput = $('#msg-input');
const btnSend = $('#btn-send');
const btnAttach = $('#btn-attach');
const btnMic = $('#btn-mic');
const btnVoice = $('#btn-voice');
const fileInput = $('#file-input');

let me = null;
let startedFor = null;
let profiles = {};        // id -> display_name
let currentChat = null;
let channel = null;
let profileChannel = null;
let messagesCache = [];
let hasMore = false;
const PAGE = 300;
const PAGE_MORE = 200;

// ---------- helpers ----------
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtTime(iso) {
  try { return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
  catch { return ''; }
}
function uuid() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0, v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}
function publicUrl(path) {
  return SUPABASE_URL + '/storage/v1/object/public/' + MEDIA_BUCKET + '/' + path;
}

// ---------- Геопозиция: ИИ подтягивает погоду «здесь и сейчас» ----------
// Координаты прикладываются к сообщению (поле geo). Разрешение спрашиваем один
// раз, дальше телефон помнит; держим кэш, чтобы отправка не ждала GPS.
let geoCache = null;                  // { lat, lon, acc, t }
let geoDenied = false;                // человек запретил доступ — больше не дёргаем
const GEO_FRESH = 10 * 60 * 1000;     // считаем координаты свежими 10 минут
const roundGeo = (n) => Math.round(n * 10000) / 10000;

function getGeo(waitMs) {
  return new Promise((resolve) => {
    if (!navigator.geolocation || geoDenied) { resolve(geoCache); return; }
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v || null); } };
    const to = setTimeout(() => finish(geoCache), waitMs || 8000);
    try {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          clearTimeout(to);
          geoCache = {
            lat: roundGeo(pos.coords.latitude),
            lon: roundGeo(pos.coords.longitude),
            acc: Math.round(pos.coords.accuracy || 0),
            t: Date.now(),
          };
          finish(geoCache);
        },
        (err) => {
          clearTimeout(to);
          if (err && err.code === 1) geoDenied = true;
          finish(geoCache);
        },
        { enableHighAccuracy: false, timeout: Math.max(1000, (waitMs || 8000) - 500), maximumAge: GEO_FRESH }
      );
    } catch (e) { clearTimeout(to); finish(geoCache); }
  });
}

function geoFresh() {
  return geoCache && (Date.now() - geoCache.t) < GEO_FRESH ? geoCache : null;
}

// Тихое обновление координат в фоне (не задерживает отправку).
function warmGeo() { getGeo(8000).catch(() => {}); }

// Координаты для отправки: свежие из кэша, иначе короткая попытка обновить.
async function geoForSend() {
  const g = geoFresh();
  if (g) { warmGeo(); return g; }
  const now = await getGeo(3000);
  return now || geoCache || null;
}

// ---------- Маркеры в ответах ИИ: [[route: место]] -> кнопки навигатора ----------
function splitMarkers(body) {
  let text = String(body || '');
  const m = text.match(/\[\[route:\s*([^\]]{1,120})\]\]/i);
  const route = m ? m[1].trim() : null;
  text = text.replace(/\s*\[\[(?:route|weather):[^\]]*\]\]\s*/gi, '\n').trim();
  return { text, route };
}

// Яндекс — приоритет (Карты/Навигатор), Google — второй, для айфонов.
function routeButtons(dest) {
  const q = encodeURIComponent(dest);
  const g = geoFresh();
  const here = g ? (g.lat + ',' + g.lon) : '';
  const yandex = here
    ? 'https://yandex.ru/maps/?rtext=' + here + '~' + q + '&rtt=auto'
    : 'https://yandex.ru/maps/?text=' + q;
  const google = here
    ? 'https://www.google.com/maps/dir/?api=1&origin=' + here + '&destination=' + q + '&travelmode=driving'
    : 'https://www.google.com/maps/search/?api=1&query=' + q;
  const wrap = document.createElement('div');
  wrap.className = 'route-btns';
  // Яндекс — первый на любом телефоне (и на айфоне тоже): если приложение
  // установлено, система откроет Яндекс Карты или Яндекс Навигатор.
  // Google — просто запасной вариант, для всех, не только для айфонов.
  wrap.innerHTML =
    '<a class="route-btn primary" href="' + esc(yandex) + '" target="_blank" rel="noopener" title="Открыть в Яндекс Картах или Яндекс Навигаторе">Яндекс</a>' +
    '<a class="route-btn" href="' + esc(google) + '" target="_blank" rel="noopener" title="Открыть в Google Картах (запасной вариант)">Google</a>';
  return wrap;
}
// ---------- auth: вход в один тап (без паролей) ----------
function renderWho() {
  whoList.innerHTML = '';
  for (const m of MEMBERS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'who-btn';
    b.innerHTML = '<span class="who-av">' + esc((m.name || '?').trim().charAt(0)) + '</span>' +
                  '<span class="who-nm">' + esc(m.name) + '</span>';
    b.addEventListener('click', () => enterAs(m, b));
    whoList.appendChild(b);
  }
}

function withTimeout(promise, ms, message) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms)),
  ]);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// Мобильные сети (мобильный интернет, Wi-Fi с плохим сигналом, Cloudflare)
// часто рвут соединение с Supabase на первом запросе. Поэтому любую сетевую
// операцию повторяем 3 раза с нарастающей паузой, а не «вешаемся».
function isNetErr(err) {
  if (!err) return false;
  if (err.name === 'AbortError' || err.name === 'TypeError') return true;
  const m = String((err && (err.message || err.error_description)) || err);
  return /fetch|network|networkerror|timeout|timed out|aborted|failed to load|load failed|err_|превышено/i.test(m);
}

// Для записи (отправка сообщения, создание диалога, загрузка файла) повторы
// опасны — можно задвоить. Но таймаут обязателен, иначе кнопка «зависнет».
async function guard(promise, ms, what) {
  try {
    return await withTimeout(Promise.resolve(promise), ms, what);
  } catch (e) {
    return { data: null, error: e };
  }
}

async function q(fn, tries = 3) {
  let lastErr = null;
  for (let i = 1; i <= tries; i++) {
    try {
      const res = await withTimeout(Promise.resolve().then(fn), 15000, 'превышено время ожидания');
      if (res && res.error && isNetErr(res.error)) lastErr = res.error;
      else return res;
    } catch (e) { lastErr = e; }
    if (i < tries) await sleep(600 * i);
  }
  throw lastErr || new Error('сеть недоступна');
}

const LOGIN_TRIES = 3;
const LOGIN_TIMEOUT = 12000;

async function enterAs(m, btn) {
  authMsg.textContent = '';
  const label = btn ? btn.querySelector('.who-nm') : null;
  const prev = label ? label.textContent : '';
  if (btn) { btn.disabled = true; btn.classList.add('busy'); }
  try {
    let session = null;
    let lastErr = null;
    for (let i = 1; i <= LOGIN_TRIES; i++) {
      if (label) label.textContent = i === 1 ? 'Вхожу…' : 'Ещё раз…';
      if (i > 1) {
        authMsg.style.color = 'var(--muted)';
        authMsg.textContent = 'Связь нестабильна, пробую ещё раз (' + i + '/' + LOGIN_TRIES + ')…';
      }
      try {
        const res = await withTimeout(
          sb.auth.signInWithPassword({ email: m.email, password: m.password }),
          LOGIN_TIMEOUT,
          'сервер не ответил'
        );
        if (res.error) throw res.error;
        if (!res.data || !res.data.session) throw new Error('не удалось получить сессию');
        session = res.data.session;
        break;
      } catch (err) {
        lastErr = err;
        if (i < LOGIN_TRIES) await sleep(700 * i);
      }
    }
    if (!session) throw lastErr || new Error('нет связи');
    try { localStorage.setItem('family_member', m.name); } catch (e) {}
    authMsg.textContent = '';
    await start(session);
  } catch (err) {
    const hint = navigator.onLine === false ? ' Похоже, нет интернета.' : '';
    authMsg.style.color = 'var(--danger)';
    authMsg.textContent = 'Не удалось войти: ' + (err.message || err) + '.' + hint + ' Нажмите своё имя ещё раз.';
  } finally {
    if (btn) { btn.disabled = false; btn.classList.remove('busy'); }
    if (label) label.textContent = prev;
  }
}

btnManual.addEventListener('click', () => { $('#pick-card').classList.add('hidden'); authForm.classList.remove('hidden'); });
btnPick.addEventListener('click', () => { authForm.classList.add('hidden'); $('#pick-card').classList.remove('hidden'); });

authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  authMsg.textContent = '';
  const email = $('#email').value.trim();
  const password = $('#password').value;
  btnSubmit.disabled = true;
  try {
    const { error } = await sb.auth.signInWithPassword({ email, password });
    if (error) throw error;
  } catch (err) {
    authMsg.style.color = 'var(--danger)';
    authMsg.textContent = err.message || String(err);
  } finally {
    btnSubmit.disabled = false;
  }
});

// Смены пользователя в интерфейсе нет: вошёл — и всё. На случай сломанной
// сессии выход спрятан в долгом нажатии на своё имя.
let lpTimer = null;
function startLp() {
  lpTimer = setTimeout(() => {
    lpTimer = null;
    if (confirm('Выйти из аккаунта?')) {
      try { localStorage.removeItem('family_member'); } catch (e) {}
      sb.auth.signOut();
    }
  }, 900);
}
function cancelLp() { if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; } }
meNameEl.addEventListener('pointerdown', startLp);
meNameEl.addEventListener('pointerup', cancelLp);
meNameEl.addEventListener('pointerleave', cancelLp);
meNameEl.addEventListener('pointercancel', cancelLp);

// ---------- lifecycle ----------
async function start(session) {
  if (startedFor === session.user.id) return;
  startedFor = session.user.id;
  me = session.user;
  authView.classList.add('hidden');
  appView.classList.remove('hidden');
  // Сначала показываем экран, данные подгружаем следом — чтобы медленная
  // сеть не выглядела как «зависло».
  meNameEl.textContent = (me.user_metadata && me.user_metadata.display_name) || me.email;
  try { await loadProfiles(); } catch (e) { console.warn('profiles', e); }
  meNameEl.textContent = profiles[me.id] || me.email;
  try { subscribeProfiles(); } catch (e) { console.warn('realtime', e); }
  warmGeo();   // заранее спрашиваем геопозицию: к первой отправке координаты уже будут
  try { await loadChats(); } catch (e) { console.warn('chats', e); }
}

function stop() {
  startedFor = null; me = null; currentChat = null; profiles = {}; messagesCache = []; typingEl = null;
  if (channel) { sb.removeChannel(channel); channel = null; }
  if (profileChannel) { sb.removeChannel(profileChannel); profileChannel = null; }
  chatListEl.innerHTML = '';
  messagesEl.innerHTML = '';
  chatTitleEl.textContent = 'Мой ИИ';
  msgInput.disabled = true; btnSend.disabled = true; btnAttach.disabled = true; btnMic.disabled = true;
  appView.classList.remove('chat-open');
  appView.classList.add('hidden');
  authView.classList.remove('hidden');
  hasMore = false;
  authForm.classList.add('hidden');
  const pc = $('#pick-card'); if (pc) pc.classList.remove('hidden');
  const md = $('#modal'); if (md) md.classList.add('hidden');
  const em = $('#email'); if (em) em.value = '';
  const pw = $('#password'); if (pw) pw.value = '';
  authMsg.textContent = '';
}

// ---------- profiles ----------
async function loadProfiles() {
  const { data, error } = await q(() => sb.from('profiles').select('id,display_name'));
  if (error) { console.warn(error); return; }
  profiles = {};
  for (const p of data) profiles[p.id] = p.display_name;
}

function subscribeProfiles() {
  profileChannel = sb.channel('profiles-rt')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'profiles' }, async () => {
      await loadProfiles();
      meNameEl.textContent = profiles[me.id] || me.email;
      renderMessages();
    })
    .subscribe();
}

// ---------- chats ----------
async function loadChats() {
  let data = [], error = null;
  try {
    const res = await q(() => sb.from('chats').select('id,title,kind,created_at').order('created_at'));
    data = res.data || []; error = res.error;
  } catch (e) { error = e; }
  if (error) {
    console.warn(error);
    chatListEl.innerHTML = '<div class="chat-item"><span class="t muted">Не удалось загрузить диалоги. Нажмите, чтобы повторить.</span></div>';
    const retryEl = chatListEl.querySelector('.chat-item');
    if (retryEl) retryEl.addEventListener('click', () => { loadChats(); });
    return;
  }
  chatListEl.innerHTML = '';
  if (!data.length) {
    chatListEl.innerHTML = '<div class="chat-item"><span class="t muted">Диалогов пока нет</span></div>';
    return;
  }
  for (const c of data) {
    const div = document.createElement('div');
    div.className = 'chat-item' + (currentChat && currentChat.id === c.id ? ' active' : '');
    div.innerHTML = '<span class="t">' + esc(c.title || 'Без названия') + '</span>';
    div.addEventListener('click', () => openChat(c));
    chatListEl.appendChild(div);
  }
  // На телефоне сначала показываем список диалогов, чтобы было видно,
  // где начать новый; на широком экране можно сразу открыть первый.
  const wide = window.matchMedia('(min-width: 721px)').matches;
  if (!currentChat && data.length && wide) openChat(data[0]);
}

// ---------- новый диалог ----------
const modal = $('#modal');
const newChatTitle = $('#new-chat-title');

function openNewChat() {
  if (!me) return;
  newChatTitle.value = '';
  modal.classList.remove('hidden');
  setTimeout(() => { try { newChatTitle.focus(); } catch (e) {} }, 60);
}
function closeNewChat() { modal.classList.add('hidden'); }

async function createChat() {
  if (!me) return;
  const title = (newChatTitle.value.trim() || 'Новый диалог').slice(0, 60);
  closeNewChat();
  const res = await guard(
    sb.from('chats').insert({ kind: 'ai', title, created_by: me.id }).select().single(),
    30000, 'Создание диалога не завершилось: нет ответа сервера'
  );
  if (res.error) { alert('Не удалось создать диалог: ' + (res.error.message || res.error) + '. Проверьте связь и попробуйте ещё раз.'); return; }
  const data = res.data;
  const res2 = await guard(
    sb.from('chat_members').insert({ chat_id: data.id, user_id: me.id }),
    30000, 'Создание диалога не завершилось: нет ответа сервера'
  );
  if (res2.error) { alert('Ошибка: ' + (res2.error.message || res2.error)); return; }
  currentChat = data;          // чтобы loadChats не открыл другой диалог
  await loadChats();
  openChat(data);
}

$('#btn-new-chat').addEventListener('click', openNewChat);
$('#btn-new-chat-2').addEventListener('click', openNewChat);
$('#btn-cancel').addEventListener('click', closeNewChat);
$('#btn-create').addEventListener('click', createChat);
newChatTitle.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); createChat(); } });
modal.addEventListener('click', (e) => { if (e.target === modal) closeNewChat(); });

// ---------- messages ----------
async function openChat(chat) {
  currentChat = chat;
  chatTitleEl.textContent = chat.title || 'Чат';
  appView.classList.add('chat-open');
  msgInput.disabled = false; btnSend.disabled = false; btnAttach.disabled = false;
  btnMic.disabled = !(window.SpeechRecognition || window.webkitSpeechRecognition);
  msgInput.focus();

  if (channel) { sb.removeChannel(channel); channel = null; }

  let data = [], error = null;
  try {
    const res = await q(() => sb.from('messages')
      .select('id,chat_id,sender_id,kind,body,attachment_path,attachment_meta,created_at')
      .eq('chat_id', chat.id)
      .order('created_at', { ascending: false })
      .limit(PAGE));
    data = res.data || []; error = res.error;
  } catch (e) { error = e; }
  if (error) console.warn(error);
  messagesCache = (data || []).slice().reverse();
  hasMore = (data || []).length === PAGE;
  renderMessages();

  document.querySelectorAll('.chat-item').forEach((el) => el.classList.remove('active'));

  channel = sb.channel('chat-' + chat.id)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages', filter: 'chat_id=eq.' + chat.id }, (payload) => {
      if (payload.new.sender_id === null) hideTyping();
      messagesCache.push(payload.new);
      appendMessage(payload.new);
      if (payload.new.sender_id === null) speak(payload.new.body);   // «Федя голос» включён — читаем вслух
    })
    .subscribe();
}

function bubbleEl(m) {
  const div = document.createElement('div');
  const isAi = m.sender_id === null;
  const mine = m.sender_id === me.id;
  div.className = 'bubble' + (mine ? ' mine' : '') + (isAi ? ' ai' : '');
  const who = isAi
    ? '<span class="who">ИИ</span>'
    : (mine ? '' : '<span class="who">' + esc(profiles[m.sender_id] || 'Собеседник') + '</span>');

  let att = '';
  if (m.attachment_path) {
    const u = publicUrl(m.attachment_path);
    if (m.kind === 'image') {
      att = '<a href="' + esc(u) + '" target="_blank" rel="noopener"><img class="att-img" src="' + esc(u) + '" alt="изображение" loading="lazy"></a>';
    } else {
      const nm = (m.attachment_meta && m.attachment_meta.name) || 'файл';
      att = '<a class="att-file" href="' + esc(u) + '" target="_blank" rel="noopener">📎 ' + esc(nm) + '</a>';
    }
  }
  const parts = splitMarkers(m.body);
  const text = parts.text ? '<span class="txt">' + esc(parts.text) + '</span>' : '';
  div.innerHTML = who + att + text + '<span class="time">' + fmtTime(m.created_at) + '</span>';
  if (isAi && parts.route) div.appendChild(routeButtons(parts.route));
  div.dataset.id = m.id;
  return div;
}

let typingEl = null;
function showTyping() {
  if (typingEl) return;
  typingEl = document.createElement('div');
  typingEl.className = 'bubble ai typing';
  typingEl.innerHTML = '<i></i><i></i><i></i>';
  messagesEl.appendChild(typingEl);
  messagesEl.scrollTop = messagesEl.scrollHeight;
}
function hideTyping() {
  if (typingEl) { typingEl.remove(); typingEl = null; }
}

function loadMoreBtn() {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'load-more';
  b.textContent = '↑ Показать более раннее';
  b.addEventListener('click', loadEarlier);
  return b;
}

async function loadEarlier() {
  if (!currentChat || !messagesCache.length) return;
  const oldest = messagesCache[0].created_at;
  let data = [], error = null;
  try {
    const res = await q(() => sb.from('messages')
      .select('id,chat_id,sender_id,kind,body,attachment_path,attachment_meta,created_at')
      .eq('chat_id', currentChat.id)
      .lt('created_at', oldest)
      .order('created_at', { ascending: false })
      .limit(PAGE_MORE));
    data = res.data || []; error = res.error;
  } catch (e) { error = e; }
  if (error) { console.warn(error); return; }
  const older = (data || []).slice().reverse();
  hasMore = (data || []).length === PAGE_MORE;
  const prevH = messagesEl.scrollHeight, prevTop = messagesEl.scrollTop;
  messagesCache = older.concat(messagesCache);
  renderMessages();
  messagesEl.scrollTop = prevTop + (messagesEl.scrollHeight - prevH);
}

function renderMessages() {
  messagesEl.innerHTML = '';
  typingEl = null;
  if (hasMore) messagesEl.appendChild(loadMoreBtn());
  for (const m of messagesCache) messagesEl.appendChild(bubbleEl(m));
  const last = messagesCache[messagesCache.length - 1];
  if (last && last.sender_id === me.id) showTyping();
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function appendMessage(m) {
  messagesEl.appendChild(bubbleEl(m));
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

composer.addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = msgInput.value.trim();
  if (!body || !currentChat) return;
  msgInput.value = '';
  const g = await geoForSend();          // где мы — чтобы ИИ знал погоду «здесь»
  const row = { chat_id: currentChat.id, sender_id: me.id, kind: 'text', body };
  if (g) row.geo = { lat: g.lat, lon: g.lon, acc: g.acc };
  const { error } = await guard(
    sb.from('messages').insert(row),
    30000, 'Отправка не завершилась: нет ответа сервера'
  );
  if (error) { alert('Не удалось отправить: ' + (error.message || error) + '. Проверьте связь и попробуйте ещё раз.'); msgInput.value = body; }
  else { showTyping(); }
});

// ---------- attachments ----------
btnAttach.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', async () => {
  const f = fileInput.files && fileInput.files[0];
  fileInput.value = '';
  if (f) await sendAttachment(f);
});

async function sendAttachment(file) {
  if (!currentChat) return;
  if (file.size > 20 * 1024 * 1024) { alert('Файл больше 20 МБ — не отправить.'); return; }
  btnAttach.disabled = true;
  try {
    const ext = ((file.name.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '')) || 'bin';
    const path = me.id + '/' + currentChat.id + '/' + uuid() + '.' + ext;
    const up = await guard(
      sb.storage.from(MEDIA_BUCKET).upload(path, file, {
        contentType: file.type || 'application/octet-stream', upsert: false,
      }),
      120000, 'Загрузка файла не завершилась: нет ответа сервера'
    );
    if (up.error) throw up.error;
    const kind = (file.type || '').startsWith('image/') ? 'image' : 'file';
    const { error } = await guard(
      sb.from('messages').insert({
        chat_id: currentChat.id, sender_id: me.id, kind, body: '',
        attachment_path: path,
        attachment_meta: { name: file.name, size: file.size, type: file.type || '' },
      }),
      30000, 'Отправка не завершилась: нет ответа сервера'
    );
    if (error) throw error;
    showTyping();
  } catch (err) {
    alert('Не удалось отправить: ' + (err.message || err));
  } finally {
    btnAttach.disabled = false;
  }
}

// ---------- voice ----------
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let recog = null, recOn = false;
if (!SR) { btnMic.style.display = 'none'; }
else {
  btnMic.addEventListener('click', () => {
    if (recOn) { recog && recog.stop(); return; }
    recog = new SR();
    recog.lang = 'ru-RU';
    recog.interimResults = true;
    recog.continuous = false;
    const base = msgInput.value ? msgInput.value + ' ' : '';
    recog.onresult = (e) => {
      let txt = '';
      for (let i = e.resultIndex; i < e.results.length; i++) txt += e.results[i][0].transcript;
      msgInput.value = (base + txt).trim();
    };
    const done = () => { recOn = false; btnMic.classList.remove('rec'); };
    recog.onend = done;
    recog.onerror = done;
    recOn = true; btnMic.classList.add('rec');
    try { recog.start(); } catch { done(); }
  });
}

$('#btn-back').addEventListener('click', () => appView.classList.remove('chat-open'));

// ---------- Голос ИИ («Федя голос») ----------
// Кнопка-переключатель: нажали — ИИ читает ответы вслух, пока не нажмёшь ещё раз.
// Озвучка бесплатная, работает на самом телефоне (Web Speech Synthesis).
const synth = window.speechSynthesis;
let voiceOn = false;
let ruVoice = null;

function pickRuVoice() {
  if (!synth) return;
  const vs = synth.getVoices() || [];
  ruVoice = vs.find((v) => /^ru/i.test(v.lang)) || null;
}
function updateVoiceBtn() {
  if (!btnVoice) return;
  btnVoice.classList.toggle('on', voiceOn);
  btnVoice.textContent = voiceOn ? '🔊 Голос вкл' : '🔈 Голос';
  btnVoice.title = voiceOn ? 'ИИ говорит. Нажмите, чтобы выключить' : 'Читать ответы ИИ вслух';
}
function stripForSpeech(text) {
  return String(text || '')
    .replace(/\[\[[^\]]*\]\]/g, ' ')
    .replace(/[*_`#>~]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function speak(text) {
  if (!synth || !voiceOn) return;
  const clean = stripForSpeech(text);
  if (!clean) return;
  try { synth.cancel(); } catch (e) {}
  const u = new SpeechSynthesisUtterance(clean.slice(0, 1500));
  u.lang = 'ru-RU';
  if (ruVoice) u.voice = ruVoice;
  u.rate = 1; u.pitch = 1;
  try { synth.speak(u); } catch (e) { console.warn('speech', e); }
}
if (synth && btnVoice) {
  pickRuVoice();
  synth.onvoiceschanged = pickRuVoice;
  btnVoice.addEventListener('click', () => {
    voiceOn = !voiceOn;
    updateVoiceBtn();
    if (!voiceOn) { try { synth.cancel(); } catch (e) {} }
    else {
      const last = messagesCache.slice().reverse().find((m) => m.sender_id === null && m.body);
      if (last) speak(last.body);
    }
  });
  updateVoiceBtn();
} else if (btnVoice) {
  btnVoice.style.display = 'none';   // телефон не умеет озвучку — прячем кнопку
}

// ---------- PWA ----------
if ('serviceWorker' in navigator) {
  // Если на телефоне остался старый кэш приложения — после обновления
  // сервис-воркера один раз перезагружаем страницу, чтобы подхватились
  // свежие app.js/styles.css.
  const hadController = !!navigator.serviceWorker.controller;
  let swReloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || swReloaded) return;
    swReloaded = true;
    try {
      if (sessionStorage.getItem('family_sw_reload')) return;
      sessionStorage.setItem('family_sw_reload', '1');
    } catch (e) {}
    window.location.reload();
  });
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js')
      .then((reg) => { try { reg.update(); } catch (e) {} })
      .catch((e) => console.warn('SW:', e));
  });
}

// ---------- Мобильный вьюпорт (Safari/Chrome): высота И смещение с учётом клавиатуры ----------
// iOS Safari при открытии клавиатуры уменьшает visualViewport.height и ещё
// прокручивает сам visualViewport (offsetTop > 0). Если учесть только высоту,
// весь экран «улетает» вверх при нажатии на поле ввода — поэтому пишем и --app-top.
function syncAppHeight() {
  const vv = window.visualViewport;
  const h = vv ? vv.height : window.innerHeight;
  const top = vv ? vv.offsetTop : 0;
  if (h) document.documentElement.style.setProperty('--app-h', Math.round(h) + 'px');
  document.documentElement.style.setProperty('--app-top', Math.round(top || 0) + 'px');
  // Клавиатура открыта: верх экрана уже не край телефона, «вырез» учитывать не надо.
  const kb = vv ? (window.innerHeight - vv.height) > 120 : false;
  document.documentElement.classList.toggle('kb-open', kb);
}

// После открытия клавиатуры держим последнее сообщение на виду, но только если
// человек и так был внизу (иначе он читает старые сообщения — не мешаем).
function keepBottom() {
  if (appView.classList.contains('hidden') || !appView.classList.contains('chat-open')) return;
  const near = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 140;
  if (near) messagesEl.scrollTop = messagesEl.scrollHeight;
}

function onViewportChange() {
  syncAppHeight();
  keepBottom();
}

if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', onViewportChange);
  window.visualViewport.addEventListener('scroll', onViewportChange);
}
window.addEventListener('resize', onViewportChange);
window.addEventListener('orientationchange', () => setTimeout(onViewportChange, 200));
syncAppHeight();

msgInput.addEventListener('focus', () => {
  setTimeout(() => {
    syncAppHeight();
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }, 300);
});

// ---------- boot ----------
window.addEventListener('unhandledrejection', (e) => {
  const r = e.reason;
  const msg = (r && (r.message || r.error_description)) || String(r || 'неизвестная ошибка');
  console.warn('unhandled', r);
  if (authView && !authView.classList.contains('hidden')) {
    authMsg.style.color = 'var(--danger)';
    authMsg.textContent = 'Ошибка: ' + msg;
  }
});

// ---------- Проверка связи с сервером (видно прямо на экране входа) ----------
function netSay(text, bad, retry) {
  document.querySelectorAll('#net-status').forEach((el) => {
    el.textContent = text || '';
    el.style.color = bad ? 'var(--danger)' : 'var(--muted)';
    if (retry) {
      el.style.cursor = 'pointer';
      el.style.textDecoration = 'underline';
      el.onclick = () => { el.onclick = null; checkConnection(); };
    } else {
      el.style.cursor = '';
      el.style.textDecoration = '';
      el.onclick = null;
    }
  });
}

async function checkConnection() {
  netSay('Проверяю связь с сервером…');
  const t0 = Date.now();
  try {
    const c = new AbortController();
    const to = setTimeout(() => c.abort(), 9000);
    const r = await fetch(SUPABASE_URL + '/auth/v1/health', {
      signal: c.signal, cache: 'no-store', headers: { apikey: SUPABASE_ANON_KEY },
    });
    clearTimeout(to);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    netSay('Связь с сервером: есть ✓');
    setTimeout(() => { document.querySelectorAll('#net-status').forEach((el) => { if (el.textContent.indexOf('есть') >= 0) netSay(''); }); }, 2500);
    return true;
  } catch (e) {
    const secs = Math.round((Date.now() - t0) / 1000);
    const why = (e && (e.name && e.name !== 'Error' ? e.name : e.message)) || 'ошибка';
    netSay('Нет связи с сервером: ' + why + ' (' + secs + ' с). Проверьте интернет и нажмите здесь, чтобы повторить.', true, true);
    return false;
  }
}

(async () => {
  renderWho();
  sb.auth.onAuthStateChange((_e, session) => {
    if (session) start(session); else stop();
  });
  checkConnection();
  try {
    const { data } = await withTimeout(sb.auth.getSession(), 8000, 'сессия не загрузилась');
    if (data && data.session) await start(data.session);
  } catch (e) { console.warn('session', e); }
})();
