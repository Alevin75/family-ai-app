import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { SUPABASE_URL, SUPABASE_ANON_KEY, MEMBERS } from './config.js';

const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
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

async function enterAs(m, btn) {
  authMsg.textContent = '';
  if (btn) { btn.disabled = true; btn.classList.add('busy'); }
  try {
    const { data, error } = await sb.auth.signInWithPassword({ email: m.email, password: m.password });
    if (error) throw error;
    try { localStorage.setItem('family_member', m.name); } catch (e) {}
    if (data && data.session) await start(data.session);
  } catch (err) {
    authMsg.style.color = 'var(--danger)';
    authMsg.textContent = 'Не удалось войти: ' + (err.message || err);
  } finally {
    if (btn) { btn.disabled = false; btn.classList.remove('busy'); }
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
  await loadProfiles();
  meNameEl.textContent = profiles[me.id] || me.email;
  subscribeProfiles();
  await loadChats();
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
  const { data, error } = await sb.from('profiles').select('id,display_name');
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
  const { data, error } = await sb.from('chats').select('id,title,kind,created_at').order('created_at');
  if (error) { console.warn(error); return; }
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
  const { data, error } = await sb.from('chats').insert({ kind: 'ai', title, created_by: me.id }).select().single();
  if (error) { alert('Не удалось создать диалог: ' + error.message); return; }
  const { error: e2 } = await sb.from('chat_members').insert({ chat_id: data.id, user_id: me.id });
  if (e2) { alert('Ошибка: ' + e2.message); return; }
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

  const { data, error } = await sb.from('messages')
    .select('id,chat_id,sender_id,kind,body,attachment_path,attachment_meta,created_at')
    .eq('chat_id', chat.id)
    .order('created_at', { ascending: false })
    .limit(PAGE);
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
  const text = m.body ? '<span class="txt">' + esc(m.body) + '</span>' : '';
  div.innerHTML = who + att + text + '<span class="time">' + fmtTime(m.created_at) + '</span>';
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
  const { data, error } = await sb.from('messages')
    .select('id,chat_id,sender_id,kind,body,attachment_path,attachment_meta,created_at')
    .eq('chat_id', currentChat.id)
    .lt('created_at', oldest)
    .order('created_at', { ascending: false })
    .limit(PAGE_MORE);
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
  const { error } = await sb.from('messages').insert({ chat_id: currentChat.id, sender_id: me.id, kind: 'text', body });
  if (error) { alert('Ошибка: ' + error.message); msgInput.value = body; }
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
    const { error: upErr } = await sb.storage.from(MEDIA_BUCKET).upload(path, file, {
      contentType: file.type || 'application/octet-stream', upsert: false,
    });
    if (upErr) throw upErr;
    const kind = (file.type || '').startsWith('image/') ? 'image' : 'file';
    const { error } = await sb.from('messages').insert({
      chat_id: currentChat.id, sender_id: me.id, kind, body: '',
      attachment_path: path,
      attachment_meta: { name: file.name, size: file.size, type: file.type || '' },
    });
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

// ---------- PWA ----------
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW:', e));
  });
}

// ---------- Мобильный вьюпорт (Safari/Chrome): высота с учётом клавиатуры ----------
function syncAppHeight() {
  const vv = window.visualViewport;
  const h = vv ? vv.height : window.innerHeight;
  if (h) document.documentElement.style.setProperty('--app-h', Math.round(h) + 'px');
}
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', syncAppHeight);
  window.visualViewport.addEventListener('scroll', syncAppHeight);
}
window.addEventListener('resize', syncAppHeight);
window.addEventListener('orientationchange', () => setTimeout(syncAppHeight, 200));
syncAppHeight();

msgInput.addEventListener('focus', () => {
  setTimeout(() => {
    syncAppHeight();
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }, 300);
});

// ---------- boot ----------
(async () => {
  renderWho();
  const { data } = await sb.auth.getSession();
  if (data.session) await start(data.session);
  sb.auth.onAuthStateChange((_e, session) => {
    if (session) start(session); else stop();
  });
})();
