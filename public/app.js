// Shared helpers
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const naira = n => '₦' + Number(n || 0).toLocaleString('en-NG');
const STATUS = { awaiting_payment: 'Awaiting payment', paid: 'Paid', ready: 'Ready for pickup', assigned: 'Rider assigned', picked_up: 'On the way', delivered: 'Delivered', cancelled: 'Cancelled' };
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
