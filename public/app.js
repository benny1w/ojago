// Shared helpers
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const naira = n => '₦' + Number(n || 0).toLocaleString('en-NG');
const STATUS = { awaiting_payment: 'Awaiting payment', paid: 'Payment confirmed', accepted: 'Shop is preparing', rider_assigned: 'Rider assigned', ready: 'Ready', picked_up: 'On the way', delivered: 'Delivered', completed: 'Collected', cancelled: 'Cancelled' };
const badge = s => `<span class="badge s-${esc(s)}">${esc(STATUS[s] || s)}</span>`;

function toast(msg, bad) {
  let t = $('#toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; document.body.appendChild(t); }
  t.textContent = msg; t.className = 'show' + (bad ? ' bad' : '');
  clearTimeout(t._t); t._t = setTimeout(() => t.className = '', 3200);
}

async function api(url, { method = 'GET', body, token } = {}) {
  const r = await fetch(url, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { 'x-token': token } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(d.error || 'Request failed'); e.status = r.status; throw e; }
  return d;
}

const waLink = (phone, text) => {
  let p = String(phone).replace(/\D/g, '');
  if (p.startsWith('0')) p = '234' + p.slice(1);
  return `https://wa.me/${p}?text=${encodeURIComponent(text)}`;
};

function compressImage(file, max = 1000, q = 0.82) {
  return new Promise((resolve, reject) => {
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => {
      const s = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', q));
    };
    img.onerror = () => reject(new Error('Could not read that image'));
    img.src = url;
  });
}

function copyText(text) {
  (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject()).then(() => toast('Copied!'), () => prompt('Copy this link:', text));
}

// ---- one account for everyone (customer first; vendor and rider are added from the account) ----
// Each browser tab keeps its own login (sessionStorage), so you can test as buyer, vendor and rider in different tabs.
// A new tab starts with the last login from localStorage, then goes its own way.
const getToken = () => { try { let t = sessionStorage.getItem('utoken'); if (!t) { t = localStorage.getItem('utoken'); if (t) sessionStorage.setItem('utoken', t); } return t; } catch { return null; } };
const setToken = t => { if (!t) pushDrop(getToken()); try { if (t) { sessionStorage.setItem('utoken', t); localStorage.setItem('utoken', t); } else { sessionStorage.removeItem('utoken'); localStorage.removeItem('utoken'); } } catch {} };
// Draws a log in / sign up form into `el`. Calls onDone() once the person is logged in.
function renderAuth(el, onDone, { note = '', mode = 'login' } = {}) {
  el.innerHTML = `<div class="tabs"><button class="${mode === 'login' ? 'on' : ''}" id="atl">Log in</button><button class="${mode === 'signup' ? 'on' : ''}" id="ats">Create account</button></div>
    ${note ? `<div class="note" style="margin-top:0">${esc(note)}</div>` : ''}
    ${mode === 'login' ? `<label>Email or phone number</label><input id="al" autocomplete="username"><label>Password</label><input id="ap" type="password" autocomplete="current-password">
      <button class="btn block" id="ago" style="margin-top:14px">Log in</button><p style="text-align:center;margin:12px 0 0"><a href="#" id="afg">Forgot password?</a></p>` : `
      <label>Full name</label><input id="an" autocomplete="name"><label>Email</label><input id="ae" type="email" autocomplete="email">
      <label>Phone number (WhatsApp)</label><input id="aph" type="tel" autocomplete="tel"><label>Password (min 6)</label><input id="ap" type="password" autocomplete="new-password">
      <button class="btn block" id="ago" style="margin-top:14px">Create account</button>`}`;
  if (el.querySelector('#afg')) el.querySelector('#afg').onclick = e => { e.preventDefault(); renderForgot(el, onDone, note); };
  el.querySelector('#atl').onclick = () => renderAuth(el, onDone, { note, mode: 'login' });
  el.querySelector('#ats').onclick = () => renderAuth(el, onDone, { note, mode: 'signup' });
  const go = async () => {
    const q = s => el.querySelector(s);
    try {
      const d = mode === 'login'
        ? await api('/api/user/login', { method: 'POST', body: { login: q('#al').value, password: q('#ap').value } })
        : await api('/api/user/signup', { method: 'POST', body: { name: q('#an').value, email: q('#ae').value, phone: q('#aph').value, password: q('#ap').value } });
      setToken(d.token); onDone(d.user);
    } catch (e) { toast(e.message, true); }
  };
  el.querySelector('#ago').onclick = go;
  el.querySelectorAll('input').forEach(i => i.onkeydown = e => { if (e.key === 'Enter') go(); });
}

// Sound + vibration + toast for new work (used by the vendor and rider pages).
let _ac;
function unlockSound() { try { _ac = _ac || new (window.AudioContext || window.webkitAudioContext)(); _ac.resume(); } catch {} }
document.addEventListener('click', unlockSound, { once: true });
function beepAlert(msg) {
  toast(msg);
  try { navigator.vibrate && navigator.vibrate([300, 150, 300]); } catch {}
  try { unlockSound(); [0, 0.25].forEach(t => { const o = _ac.createOscillator(), g = _ac.createGain(); o.frequency.value = 880; o.connect(g); g.connect(_ac.destination); g.gain.setValueAtTime(0.2, _ac.currentTime + t); g.gain.exponentialRampToValueAtTime(0.001, _ac.currentTime + t + 0.2); o.start(_ac.currentTime + t); o.stop(_ac.currentTime + t + 0.22); }); } catch {}
  try { if ('Notification' in window && Notification.permission === 'granted' && document.hidden) new Notification(msg); } catch {}
}

async function renderForgot(el, onDone, note) {
  let wa = '';
  try { wa = (await api('/api/config')).supportWhatsapp || ''; } catch {}
  el.innerHTML = `<h3 style="margin-top:0">Forgot your password?</h3>
    <label>Your email or phone number</label><input id="fl">
    <button class="btn block" id="fq" style="margin-top:10px">Ask support for a code</button>
    <div id="fm" class="note hidden"></div>
    <hr style="border:0;border-top:1px solid var(--bd);margin:16px 0">
    <p class="mut" style="margin-top:0">Got your 6-digit code from support? Enter it here.</p>
    <label>6-digit code</label><input id="fc" inputmode="numeric" maxlength="6"><label>New password (min 6)</label><input id="fp" type="password" autocomplete="new-password">
    <button class="btn block green" id="fr" style="margin-top:10px">Set new password</button>
    <p style="text-align:center;margin:12px 0 0"><a href="#" id="fb">Back to log in</a></p>`;
  el.querySelector('#fb').onclick = e => { e.preventDefault(); renderAuth(el, onDone, { note }); };
  el.querySelector('#fq').onclick = async () => {
    const id = el.querySelector('#fl').value.trim(); if (!id) return toast('Enter your email or phone number', true);
    try {
      await api('/api/user/forgot', { method: 'POST', body: { login: id } });
      const m = el.querySelector('#fm'); m.classList.remove('hidden');
      m.innerHTML = `Request sent. Support will give you a 6-digit code.${wa ? ` To get it faster, <a target="_blank" rel="noopener" href="${esc(waLink(wa, 'Hi, I forgot my password. My login is ' + id))}">message us on WhatsApp</a>.` : ''}`;
    } catch (e) { toast(e.message, true); }
  };
  el.querySelector('#fr').onclick = async () => {
    try {
      await api('/api/user/reset', { method: 'POST', body: { login: el.querySelector('#fl').value, code: el.querySelector('#fc').value, password: el.querySelector('#fp').value } });
      toast('Password changed. Log in with your new password.'); renderAuth(el, onDone, { note });
    } catch (e) { toast(e.message, true); }
  };
}

// ---- install as an app + phone alerts + support chat ----
let _installEvt = null;
addEventListener('beforeinstallprompt', e => { e.preventDefault(); _installEvt = e; document.dispatchEvent(new Event('installready')); });
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
async function installApp() {
  if (_installEvt) { _installEvt.prompt(); try { await _installEvt.userChoice; } catch {} _installEvt = null; return; }
  if (isStandalone()) return toast('The app is already installed.');
  if (/iphone|ipad|ipod/i.test(navigator.userAgent)) return toast('On iPhone: tap Share, then Add to Home Screen.');
  toast('Open your browser menu and choose Install app or Add to Home screen.');
}
const canInstall = () => !isStandalone();
if ('serviceWorker' in navigator) addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
const urlB64 = b => { const p = '='.repeat((4 - b.length % 4) % 4), r = atob((b + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from([...r].map(c => c.charCodeAt(0))); };
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
async function pushSubscribe(token, ask) {
  if (!pushSupported() || !token || Notification.permission === 'denied') return false;
  if (Notification.permission === 'default') { if (!ask) return false; if (await Notification.requestPermission() !== 'granted') return false; }
  try {
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64((await api('/api/push/key')).key) });
    await api('/api/push/subscribe', { method: 'POST', token, body: { subscription: sub.toJSON() } });
    return true;
  } catch (e) { return false; }
}
async function pushDrop(token) {
  if (!pushSupported() || !token) return;
  try { const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription(); if (sub) api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }).catch(() => {}); } catch {}
}
// Call after login. Subscribes quietly if allowed already, otherwise shows a "Turn on alerts" button.
function pushStart(token) {
  const old = document.getElementById('pushchip'); if (old) old.remove();
  if (!pushSupported() || !token) return;
  if (Notification.permission === 'granted') return void pushSubscribe(token, false);
  if (Notification.permission !== 'default') return;
  const b = document.createElement('button'); b.id = 'pushchip'; b.className = 'btn ghost sm'; b.textContent = '🔔 Turn on phone alerts';
  b.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:50;background:#fff;box-shadow:0 2px 10px rgba(0,0,0,.2)';
  b.onclick = async () => { if (await pushSubscribe(token, true)) { b.remove(); toast('Alerts are on'); } else toast('Alerts are blocked. Allow notifications for this site in your browser settings.', true); };
  document.body.appendChild(b);
}

let _sup = null;
function unmountSupport() { if (_sup) { clearInterval(_sup.t); _sup.root.remove(); _sup = null; } }
function mountSupport(getTok) {
  unmountSupport();
  const root = document.createElement('div'); root.id = 'supportroot';
  root.innerHTML = `<style>
    #supbtn{position:fixed;right:12px;bottom:12px;z-index:50;width:52px;height:52px;border-radius:50%;border:0;background:var(--a);color:#fff;font-size:24px;box-shadow:0 2px 10px rgba(0,0,0,.3);cursor:pointer}
    #supbtn b{position:absolute;top:-4px;right:-4px;background:#d93a3a;color:#fff;border-radius:99px;font-size:12px;min-width:20px;height:20px;line-height:20px}
    #suppanel{position:fixed;right:12px;bottom:72px;z-index:51;width:min(340px,calc(100vw - 24px));height:min(440px,70vh);background:#fff;border:1px solid var(--bd);border-radius:16px;box-shadow:0 6px 24px rgba(0,0,0,.25);display:flex;flex-direction:column;overflow:hidden}
    #suppanel header{padding:12px;font-weight:700;border-bottom:1px solid var(--bd);display:flex;justify-content:space-between}
    #supmsgs{flex:1;overflow:auto;padding:10px;display:flex;flex-direction:column;gap:6px}
    .sm{max-width:80%;padding:8px 11px;border-radius:12px;font-size:14px;white-space:pre-wrap;word-break:break-word}.sm.me{align-self:flex-end;background:var(--a);color:#fff}.sm.them{align-self:flex-start;background:#eee}
    #suppanel form{display:flex;gap:6px;padding:8px;border-top:1px solid var(--bd)}#suppanel input{flex:1;margin:0}
  </style><button id="supbtn" aria-label="Support chat">💬</button>`;
  document.body.appendChild(root);
  const st = _sup = { root, open: false, unread: 0, t: null, last: '' };
  const btn = root.querySelector('#supbtn');
  const badge = () => { const b = btn.querySelector('b'); if (b) b.remove(); if (st.unread) btn.insertAdjacentHTML('beforeend', `<b>${st.unread}</b>`); };
  const draw = msgs => {
    const box = root.querySelector('#supmsgs'); if (!box) return;
    const sig = msgs.map(m => m.id).join(); if (sig === st.last) return; st.last = sig;
    box.innerHTML = msgs.length ? msgs.map(m => `<div class="sm ${m.from === 'user' ? 'me' : 'them'}">${esc(m.text)}</div>`).join('') : '<div class="mut" style="text-align:center;margin-top:20px">Ask us anything. We reply here.</div>';
    box.scrollTop = box.scrollHeight;
  };
  const poll = async () => {
    const token = getTok(); if (!token) return;
    try {
      const d = await api('/api/support' + (st.open ? '?open=1' : ''), { token });
      if (st.open) { draw(d.messages); st.unread = 0; }
      else { if (d.unread > st.unread) beepAlert('Support replied'); st.unread = d.unread; }
      badge();
    } catch {}
  };
  btn.onclick = () => {
    if (st.open) { root.querySelector('#suppanel').remove(); st.open = false; return; }
    st.open = true; st.last = '';
    const p = document.createElement('div'); p.id = 'suppanel';
    p.innerHTML = `<header><span>Support chat</span><span class="mut" style="font-weight:400">We usually reply within minutes</span></header><div id="supmsgs"></div><form><input id="supin" maxlength="500" placeholder="Type a message…" autocomplete="off"><button class="btn sm">Send</button></form>`;
    root.appendChild(p);
    p.querySelector('form').onsubmit = async e => {
      e.preventDefault(); const i = p.querySelector('#supin'), text = i.value.trim(); if (!text) return; i.value = '';
      try { await api('/api/support', { method: 'POST', token: getTok(), body: { text } }); poll(); } catch (er) { toast(er.message, true); }
    };
    poll();
  };
  st.t = setInterval(poll, 12000); poll();
}
