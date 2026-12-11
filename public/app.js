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
const setToken = t => { try { if (t) { sessionStorage.setItem('utoken', t); localStorage.setItem('utoken', t); } else { sessionStorage.removeItem('utoken'); localStorage.removeItem('utoken'); } } catch {} };
// Draws a log in / sign up form into `el`. Calls onDone() once the person is logged in.
function renderAuth(el, onDone, { note = '', mode = 'login' } = {}) {
  el.innerHTML = `<div class="tabs"><button class="${mode === 'login' ? 'on' : ''}" id="atl">Log in</button><button class="${mode === 'signup' ? 'on' : ''}" id="ats">Create account</button></div>
    ${note ? `<div class="note" style="margin-top:0">${esc(note)}</div>` : ''}
    ${mode === 'login' ? `<label>Email or phone number</label><input id="al" autocomplete="username"><label>Password</label><input id="ap" type="password" autocomplete="current-password">
      <button class="btn block" id="ago" style="margin-top:14px">Log in</button>` : `
      <label>Full name</label><input id="an" autocomplete="name"><label>Email</label><input id="ae" type="email" autocomplete="email">
      <label>Phone number (WhatsApp)</label><input id="aph" type="tel" autocomplete="tel"><label>Password (min 6)</label><input id="ap" type="password" autocomplete="new-password">
      <button class="btn block" id="ago" style="margin-top:14px">Create account</button>`}`;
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
