'use strict';
// ShopHub — multi-vendor marketplace MVP. Zero dependencies (Node 18+).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const DELIVERY_FEE = Number(process.env.DELIVERY_FEE || 1500);
const SITE_NAME = process.env.SITE_NAME || 'ShopHub';
const AUTO_APPROVE = process.env.AUTO_APPROVE === '1';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UP_DIR = path.join(DATA_DIR, 'uploads');
const PUB_DIR = path.join(__dirname, 'public');
const DB_FILE = path.join(DATA_DIR, 'db.json');

// Supabase storage (optional). Set SUPABASE_URL and SUPABASE_SERVICE_KEY to keep data
// and photos in Supabase, so free hosts that wipe local files do not lose anything.
// Without them, data is saved in local files under DATA_DIR as before.
// Keep only the site address, so a pasted .../rest/v1/ or trailing slash still works.
const SB_URL = (() => {
  const raw = (process.env.SUPABASE_URL || '').trim();
  if (!raw) return '';
  try { return new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw).origin; }
  catch { return raw.replace(/\/+$/, ''); }
})();
const SB_KEY = (process.env.SUPABASE_SERVICE_KEY || '').trim();
const USE_SB = !!(SB_URL && SB_KEY);
const BUCKET = process.env.SUPABASE_BUCKET || 'uploads';
if (!USE_SB) fs.mkdirSync(UP_DIR, { recursive: true });

function sb(method, p, { body, headers } = {}) {
  return fetch(SB_URL + p, {
    method, body,
    headers: { apikey: SB_KEY, ...(SB_KEY.startsWith('eyJ') ? { Authorization: 'Bearer ' + SB_KEY } : {}), ...headers },
    signal: AbortSignal.timeout(20000)
  });
}

// ---------- tiny JSON database ----------
let db = { vendors: [], products: [], orders: [], riders: [], sessions: {}, visits: {}, settings: {} };

async function writeDb() {
  const json = JSON.stringify(db);
  if (!USE_SB) {
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, json);
    fs.renameSync(tmp, DB_FILE);
    return;
  }
  const r = await sb('POST', '/rest/v1/kv?on_conflict=key', {
    headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify([{ key: 'db', value: JSON.parse(json), updated_at: now() }])
  });
  if (!r.ok) throw new Error(`Supabase write failed (${r.status}) ${(await r.text()).slice(0, 200)}`);
}

async function loadDb() {
  if (!USE_SB) {
    try { Object.assign(db, JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch {}
    return;
  }
  // Never start with an empty database when Supabase cannot be read: the first save would overwrite real data.
  const r = await sb('GET', '/rest/v1/kv?key=eq.db&select=value');
  if (!r.ok) throw new Error(`Supabase read failed (${r.status}) ${(await r.text()).slice(0, 200)}. Check SUPABASE_URL, SUPABASE_SERVICE_KEY and that supabase.sql was run.`);
  const rows = await r.json();
  if (rows.length) Object.assign(db, rows[0].value);
  else await writeDb();
  const b = await sb('POST', '/storage/v1/bucket', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: BUCKET, name: BUCKET, public: true }) });
  if (!b.ok) {
    const t = await b.text();
    if (!/already exists|duplicate/i.test(t)) console.warn(`Could not create the "${BUCKET}" storage bucket (${b.status}). Create it in Supabase as a public bucket. ${t.slice(0, 160)}`);
  }
}

let saveTimer = null, saving = false, dirty = false, inflight = Promise.resolve();
function save() {
  dirty = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 50);
}
async function flush() {
  clearTimeout(saveTimer);
  if (saving) return;
  saving = true;
  while (dirty) {
    dirty = false;
    try { inflight = writeDb(); await inflight; }
    catch (e) {
      dirty = true; saving = false;
      console.error('Save failed, retrying in 3s:', e.message);
      saveTimer = setTimeout(flush, 3000);
      return;
    }
  }
  saving = false;
}
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  try {
    await Promise.race([(async () => { await inflight.catch(() => {}); await writeDb(); })(), new Promise(r => setTimeout(r, 8000))]);
  } catch (e) { console.error('Final save failed:', e.message); }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

let lastDbPing = 0;
function pingDb() {
  if (!USE_SB || Date.now() - lastDbPing < 3600e3) return;
  lastDbPing = Date.now();
  sb('GET', '/rest/v1/kv?select=key&limit=1').catch(() => {});
}

// ---------- helpers ----------
const uid = (n = 8) => crypto.randomBytes(n).toString('hex');
const str = (v, n) => String(v ?? '').trim().slice(0, n);
const now = () => new Date().toISOString();
function fail(status, error) { const e = new Error(error); e.status = status; throw e; }
function hashPw(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex');
}
function checkPw(pw, stored) {
  const [salt, h] = String(stored).split(':');
  if (!salt || !h) return false;
  const a = Buffer.from(crypto.scryptSync(pw, salt, 32).toString('hex'));
  const b = Buffer.from(h);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const hits = new Map();
function limited(ip, key, max, ms) {
  const k = key + ip, t = Date.now();
  const a = (hits.get(k) || []).filter(x => t - x < ms);
  a.push(t); hits.set(k, a);
  return a.length > max;
}
function slugify(s) { return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'shop'; }
function newSession(type, id) {
  const token = uid(24);
  db.sessions[token] = { type, id, at: Date.now() };
  save();
  return token;
}
function getAuth(req) {
  const t = req.headers['x-token'];
  if (!t) return null;
  const s = db.sessions[t];
  if (s) {
    if (Date.now() - s.at > 30 * 864e5) { delete db.sessions[t]; return null; }
    return s;
  }
  const r = db.riders.find(r => r.token === t && r.active !== false);
  return r ? { type: 'rider', id: r.id } : null;
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > limit) { reject(Object.assign(new Error('Payload too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}
const approvedVendor = id => { const v = db.vendors.find(v => v.id === id); return v && v.approved && !v.suspended ? v : null; };
function pubProduct(p) {
  const v = db.vendors.find(v => v.id === p.vendorId);
  return { id: p.id, name: p.name, description: p.description, price: p.price, category: p.category, images: p.images, stock: p.stock, featured: !!p.featured, vendorId: v.id, vendorName: v.name, vendorSlug: v.slug };
}
function vendorSelf(v) { const { passHash, ...rest } = v; return rest; }
function setStatus(o, status) { o.status = status; o.history.push({ status, at: now() }); }

// ---------- routes ----------
const routes = [];
function route(method, pattern, handler, auth) {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:([a-z]+)/gi, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler, auth });
}

// public
// The delivery fee can be changed in Admin > Settings. The DELIVERY_FEE variable is only the starting value.
const getFee = () => (db.settings && Number.isInteger(db.settings.deliveryFee) ? db.settings.deliveryFee : DELIVERY_FEE);

route('GET', '/api/config', () => ({ siteName: SITE_NAME, deliveryFee: getFee() }));

route('GET', '/api/products', ({ query }) => {
  const q = (query.q || '').toLowerCase(), cat = query.cat || '', vendor = query.vendor || '';
  const list = db.products
    .filter(p => p.active && approvedVendor(p.vendorId))
    .filter(p => !cat || p.category === cat)
    .filter(p => !q || (p.name + ' ' + p.description + ' ' + p.category).toLowerCase().includes(q))
    .filter(p => !vendor || db.vendors.find(v => v.id === p.vendorId).slug === vendor)
    .sort((a, b) => (b.featured ? 1 : 0) - (a.featured ? 1 : 0) || b.createdAt.localeCompare(a.createdAt))
    .slice(0, 200);
  return { products: list.map(pubProduct) };
});

route('GET', '/api/products/:id', ({ params }) => {
  const p = db.products.find(p => p.id === params.id);
  if (!p || !p.active || !approvedVendor(p.vendorId)) fail(404, 'Product not found');
  return { product: pubProduct(p) };
});

route('POST', '/api/track', ({ body }) => {
  const src = str(body.src, 40).toLowerCase() || 'direct';
  db.visits[src] = (db.visits[src] || 0) + 1;
  save();
  return { ok: true };
});

route('POST', '/api/orders', ({ body, ip }) => {
  if (limited(ip, 'order', 20, 600000)) fail(429, 'Too many orders, try again later');
  const b = body.buyer || {};
  const buyer = { name: str(b.name, 80), phone: str(b.phone, 20), address: str(b.address, 240) };
  if (!buyer.name || buyer.phone.replace(/\D/g, '').length < 10 || buyer.address.length < 6) fail(400, 'Enter your name, a valid phone number and delivery address');
  const items = Array.isArray(body.items) ? body.items.slice(0, 30) : [];
  if (!items.length) fail(400, 'Cart is empty');
  const byVendor = {};
  for (const it of items) {
    const qty = parseInt(it.qty, 10);
    if (!(qty >= 1 && qty <= 99)) fail(400, 'Invalid quantity');
    const p = db.products.find(p => p.id === it.productId);
    if (!p || !p.active || !approvedVendor(p.vendorId)) fail(400, 'A product in your cart is no longer available');
    if (p.stock != null && p.stock < qty) fail(400, `Only ${p.stock} left of "${p.name}"`);
    (byVendor[p.vendorId] ||= []).push({ p, qty });
  }
  const src = str(body.src, 40).toLowerCase() || 'direct';
  const created = [];
  const fee = getFee();
  for (const [vendorId, lines] of Object.entries(byVendor)) {
    const subtotal = lines.reduce((a, l) => a + l.p.price * l.qty, 0);
    const o = {
      id: uid(6), code: crypto.randomBytes(3).toString('hex').toUpperCase(), vendorId, buyer,
      items: lines.map(l => ({ productId: l.p.id, name: l.p.name, price: l.p.price, qty: l.qty })),
      subtotal, deliveryFee: fee, total: subtotal + fee,
      status: 'awaiting_payment', riderId: null, src, createdAt: now(), history: [{ status: 'awaiting_payment', at: now() }]
    };
    lines.forEach(l => { if (l.p.stock != null) l.p.stock -= l.qty; });
    db.orders.push(o);
    const v = db.vendors.find(v => v.id === vendorId);
    created.push({ code: o.code, vendor: { name: v.name, whatsapp: v.whatsapp || v.phone, bank: v.bank }, items: o.items, subtotal, deliveryFee: o.deliveryFee });
  }
  save();
  return { orders: created };
});

route('GET', '/api/track/:code', ({ params }) => {
  const o = db.orders.find(o => o.code === params.code.toUpperCase());
  if (!o) fail(404, 'Order not found. Check your code.');
  const v = db.vendors.find(v => v.id === o.vendorId);
  const r = o.riderId && db.riders.find(r => r.id === o.riderId);
  return { order: { code: o.code, status: o.status, items: o.items, subtotal: o.subtotal, deliveryFee: o.deliveryFee, vendorName: v.name, rider: r ? { name: r.name, phone: r.phone } : null, history: o.history } };
});

// vendor
route('POST', '/api/vendor/signup', ({ body, ip }) => {
  if (limited(ip, 'auth', 10, 600000)) fail(429, 'Too many attempts, try again later');
  const name = str(body.name, 80), email = str(body.email, 120).toLowerCase(), phone = str(body.phone, 20);
  const password = String(body.password || '');
  const bk = body.bank || {};
  const bank = { bankName: str(bk.bankName, 60), accountNumber: str(bk.accountNumber, 20), accountName: str(bk.accountName, 80) };
  if (!name || !/^\S+@\S+\.\S+$/.test(email) || phone.replace(/\D/g, '').length < 10) fail(400, 'Enter shop name, valid email and phone');
  if (password.length < 6) fail(400, 'Password must be at least 6 characters');
  if (!bank.bankName || !bank.accountNumber || !bank.accountName) fail(400, 'Bank details are required so buyers can pay you');
  if (db.vendors.some(v => v.email === email)) fail(409, 'Email already registered');
  let slug = slugify(name);
  if (db.vendors.some(v => v.slug === slug)) slug += '-' + uid(2);
  const v = { id: uid(6), slug, name, email, phone, whatsapp: str(body.whatsapp, 20) || phone, address: str(body.address, 240), bank, passHash: hashPw(password), approved: AUTO_APPROVE, suspended: false, createdAt: now() };
  db.vendors.push(v); save();
  return { token: newSession('vendor', v.id), vendor: vendorSelf(v) };
});

route('POST', '/api/vendor/login', ({ body, ip }) => {
  if (limited(ip, 'auth', 10, 600000)) fail(429, 'Too many attempts, try again later');
  const v = db.vendors.find(v => v.email === str(body.email, 120).toLowerCase());
  if (!v || !checkPw(String(body.password || ''), v.passHash)) fail(401, 'Wrong email or password');
  return { token: newSession('vendor', v.id), vendor: vendorSelf(v) };
});

route('GET', '/api/vendor/me', ({ auth }) => ({ vendor: vendorSelf(db.vendors.find(v => v.id === auth.id)) }), 'vendor');

route('POST', '/api/vendor/profile', ({ auth, body }) => {
  const v = db.vendors.find(v => v.id === auth.id);
  const bk = body.bank || {};
  v.phone = str(body.phone, 20) || v.phone;
  v.whatsapp = str(body.whatsapp, 20) || v.whatsapp;
  v.address = str(body.address, 240) || v.address;
  v.bank = { bankName: str(bk.bankName, 60) || v.bank.bankName, accountNumber: str(bk.accountNumber, 20) || v.bank.accountNumber, accountName: str(bk.accountName, 80) || v.bank.accountName };
  save();
  return { vendor: vendorSelf(v) };
}, 'vendor');

route('POST', '/api/upload', async ({ auth, body, ip }) => {
  if (limited(ip, 'upload', 60, 600000)) fail(429, 'Too many uploads');
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(body.dataUrl || ''));
  if (!m) fail(400, 'Only PNG, JPEG or WebP images allowed');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 3 * 1024 * 1024) fail(413, 'Image too large (max 3MB)');
  const name = uid(10) + '.' + (m[1] === 'jpeg' ? 'jpg' : m[1]);
  if (USE_SB) {
    let r;
    try { r = await sb('POST', `/storage/v1/object/${BUCKET}/${name}`, { body: buf, headers: { 'Content-Type': 'image/' + m[1], 'cache-control': 'max-age=31536000' } }); }
    catch (e) { console.error('Image upload error:', e.message); fail(502, 'Could not save the photo. Try again.'); }
    if (!r.ok) { console.error('Image upload failed', r.status, (await r.text()).slice(0, 200)); fail(502, 'Could not save the photo. Try again.'); }
  } else {
    fs.writeFileSync(path.join(UP_DIR, name), buf);
  }
  return { url: '/uploads/' + name };
}, 'vendor');

function readProduct(body, existing) {
  const name = str(body.name, 100), price = Math.round(Number(body.price));
  if (!name) fail(400, 'Product name is required');
  if (!(price > 0 && price < 1e8)) fail(400, 'Enter a valid price');
  const images = (Array.isArray(body.images) ? body.images : []).filter(u => /^\/uploads\/[a-f0-9]+\.(jpg|png|webp)$/.test(u)).slice(0, 4);
  const stock = body.stock === '' || body.stock == null ? null : parseInt(body.stock, 10);
  if (stock != null && !(stock >= 0)) fail(400, 'Invalid stock');
  return { name, price, description: str(body.description, 1000), category: str(body.category, 40) || 'General', images, stock, active: body.active !== false };
}

route('GET', '/api/vendor/products', ({ auth }) => ({ products: db.products.filter(p => p.vendorId === auth.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt)) }), 'vendor');
route('POST', '/api/vendor/products', ({ auth, body }) => {
  const p = { id: uid(5), vendorId: auth.id, featured: false, createdAt: now(), ...readProduct(body) };
  db.products.push(p); save();
  return { product: p };
}, 'vendor');
route('PUT', '/api/vendor/products/:id', ({ auth, body, params }) => {
  const p = db.products.find(p => p.id === params.id && p.vendorId === auth.id);
  if (!p) fail(404, 'Product not found');
  Object.assign(p, readProduct(body)); save();
  return { product: p };
}, 'vendor');
route('DELETE', '/api/vendor/products/:id', ({ auth, params }) => {
  const i = db.products.findIndex(p => p.id === params.id && p.vendorId === auth.id);
  if (i < 0) fail(404, 'Product not found');
  db.products.splice(i, 1); save();
  return { ok: true };
}, 'vendor');

route('GET', '/api/vendor/orders', ({ auth }) => ({ orders: db.orders.filter(o => o.vendorId === auth.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 200) }), 'vendor');
route('POST', '/api/vendor/orders/:id/status', ({ auth, params, body }) => {
  const o = db.orders.find(o => o.id === params.id && o.vendorId === auth.id);
  if (!o) fail(404, 'Order not found');
  const next = body.status;
  const ok = (next === 'paid' && o.status === 'awaiting_payment') || (next === 'ready' && o.status === 'paid') || (next === 'cancelled' && ['awaiting_payment', 'paid'].includes(o.status));
  if (!ok) fail(400, 'That status change is not allowed');
  if (next === 'cancelled') o.items.forEach(it => { const p = db.products.find(p => p.id === it.productId); if (p && p.stock != null) p.stock += it.qty; });
  setStatus(o, next); save();
  return { order: o };
}, 'vendor');

// admin
route('POST', '/api/admin/login', ({ body, ip }) => {
  if (limited(ip, 'auth', 10, 600000)) fail(429, 'Too many attempts, try again later');
  const a = Buffer.from(String(body.password || '')), b = Buffer.from(ADMIN_PASSWORD);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) fail(401, 'Wrong password');
  return { token: newSession('admin', 'admin') };
});
route('GET', '/api/admin/overview', () => {
  const delivered = db.orders.filter(o => o.status === 'delivered');
  const sources = {};
  Object.entries(db.visits).forEach(([s, n]) => { sources[s] = { visits: n, orders: 0 }; });
  db.orders.forEach(o => { (sources[o.src] ||= { visits: 0, orders: 0 }).orders++; });
  return {
    stats: { vendors: db.vendors.length, pendingVendors: db.vendors.filter(v => !v.approved).length, products: db.products.length, orders: db.orders.length, delivered: delivered.length, sales: delivered.reduce((a, o) => a + o.subtotal, 0), deliveryFees: delivered.reduce((a, o) => a + o.deliveryFee, 0) },
    sources
  };
}, 'admin');
route('GET', '/api/admin/vendors', () => ({ vendors: db.vendors.map(v => ({ ...vendorSelf(v), productCount: db.products.filter(p => p.vendorId === v.id).length, orderCount: db.orders.filter(o => o.vendorId === v.id).length })) }), 'admin');
route('POST', '/api/admin/vendors/:id', ({ params, body }) => {
  const v = db.vendors.find(v => v.id === params.id);
  if (!v) fail(404, 'Vendor not found');
  if (typeof body.approved === 'boolean') v.approved = body.approved;
  if (typeof body.suspended === 'boolean') v.suspended = body.suspended;
  save(); return { vendor: vendorSelf(v) };
}, 'admin');
route('GET', '/api/admin/products', () => ({ products: db.products.map(p => ({ ...p, vendorName: (db.vendors.find(v => v.id === p.vendorId) || {}).name })).sort((a, b) => b.createdAt.localeCompare(a.createdAt)) }), 'admin');
route('POST', '/api/admin/products/:id', ({ params, body }) => {
  const p = db.products.find(p => p.id === params.id);
  if (!p) fail(404, 'Product not found');
  if (typeof body.featured === 'boolean') p.featured = body.featured;
  if (typeof body.active === 'boolean') p.active = body.active;
  save(); return { product: p };
}, 'admin');
route('GET', '/api/admin/orders', () => ({ orders: db.orders.map(o => ({ ...o, vendor: (({ name, phone, address }) => ({ name, phone, address }))(db.vendors.find(v => v.id === o.vendorId)), rider: db.riders.find(r => r.id === o.riderId) || null })).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 300) }), 'admin');
route('POST', '/api/admin/orders/:id/assign', ({ params, body }) => {
  const o = db.orders.find(o => o.id === params.id);
  const r = db.riders.find(r => r.id === body.riderId && r.active !== false);
  if (!o || !r) fail(404, 'Order or rider not found');
  if (!['paid', 'ready', 'assigned'].includes(o.status)) fail(400, 'Order must be paid before dispatch');
  o.riderId = r.id; if (o.status !== 'assigned') setStatus(o, 'assigned'); save();
  return { order: o };
}, 'admin');
route('GET', '/api/admin/settings', () => ({ deliveryFee: getFee() }), 'admin');
route('POST', '/api/admin/settings', ({ body }) => {
  const fee = Number(body.deliveryFee);
  if (body.deliveryFee === '' || body.deliveryFee == null || !Number.isInteger(fee) || fee < 0 || fee > 1000000) fail(400, 'Enter the delivery fee as a whole number of naira, from 0 to 1,000,000');
  (db.settings ||= {}).deliveryFee = fee;
  save();
  return { deliveryFee: fee };
}, 'admin');
route('GET', '/api/admin/riders',() => ({ riders: db.riders.filter(r => r.active !== false) }), 'admin');
route('POST', '/api/admin/riders', ({ body }) => {
  const name = str(body.name, 60), phone = str(body.phone, 20);
  if (!name || !phone) fail(400, 'Rider name and phone required');
  const r = { id: uid(5), name, phone, token: uid(16), active: true };
  db.riders.push(r); save(); return { rider: r };
}, 'admin');
route('DELETE', '/api/admin/riders/:id', ({ params }) => {
  const r = db.riders.find(r => r.id === params.id);
  if (!r) fail(404, 'Rider not found');
  r.active = false; save(); return { ok: true };
}, 'admin');

// rider
route('GET', '/api/rider/orders', ({ auth }) => {
  const r = db.riders.find(r => r.id === auth.id);
  const orders = db.orders.filter(o => o.riderId === auth.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 40)
    .map(o => ({ id: o.id, code: o.code, status: o.status, items: o.items, buyer: o.buyer, subtotal: o.subtotal, deliveryFee: o.deliveryFee, vendor: (({ name, phone, address }) => ({ name, phone, address }))(db.vendors.find(v => v.id === o.vendorId)) }));
  return { rider: { name: r.name }, orders };
}, 'rider');
route('POST', '/api/rider/orders/:id/status', ({ auth, params, body }) => {
  const o = db.orders.find(o => o.id === params.id && o.riderId === auth.id);
  if (!o) fail(404, 'Order not found');
  const ok = (body.status === 'picked_up' && o.status === 'assigned') || (body.status === 'delivered' && o.status === 'picked_up');
  if (!ok) fail(400, 'That status change is not allowed');
  setStatus(o, body.status); save(); return { order: o };
}, 'rider');

// ---------- server ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const PAGES = { '/': 'index.html', '/vendor': 'vendor.html', '/admin': 'admin.html', '/rider': 'rider.html' };
const escHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function sendJson(res, status, obj) {
  const data = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'Cache-Control': 'no-store' });
  res.end(data);
}
function sendFile(res, file, cache) {
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': cache || 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    res.end(data);
  });
}
function sendProductPage(req, res, id) {
  fs.readFile(path.join(PUB_DIR, 'index.html'), 'utf8', (err, html) => {
    if (err) { res.writeHead(500); return res.end('Error'); }
    const p = db.products.find(p => p.id === id);
    let meta = '';
    if (p && p.active && approvedVendor(p.vendorId)) {
      const origin = (req.headers['x-forwarded-proto'] || 'http') + '://' + req.headers.host;
      const img = p.images[0] ? origin + p.images[0] : '';
      meta = `<title>${escHtml(p.name)} - ₦${p.price.toLocaleString('en-NG')} | ${escHtml(SITE_NAME)}</title>
<meta property="og:title" content="${escHtml(p.name)} - ₦${p.price.toLocaleString('en-NG')}">
<meta property="og:description" content="${escHtml(p.description.slice(0, 160) || 'Order now on ' + SITE_NAME)}">
<meta property="og:type" content="product">${img ? `\n<meta property="og:image" content="${escHtml(img)}">` : ''}`;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(html.replace('<!--META-->', meta));
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const pathname = decodeURIComponent(url.pathname);
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString().split(',')[0].trim();

    if (pathname.startsWith('/api/')) {
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.re.exec(pathname);
        if (!m) continue;
        const params = {}; r.keys.forEach((k, i) => params[k] = m[i + 1]);
        let auth = null;
        if (r.auth) { auth = getAuth(req); if (!auth || auth.type !== r.auth) fail(401, 'Please log in'); }
        const body = ['POST', 'PUT'].includes(req.method) ? await readBody(req, 6 * 1024 * 1024) : {};
        const out = await r.handler({ req, params, query: Object.fromEntries(url.searchParams), body, auth, ip });
        return sendJson(res, 200, out);
      }
      fail(404, 'Not found');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') fail(405, 'Method not allowed');
    if (pathname === '/health') {
      pingDb();
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      return res.end('ok');
    }
    if (pathname.startsWith('/uploads/')) {
      const name = path.basename(pathname);
      if (USE_SB) {
        if (!/^[a-f0-9]+\.(jpg|png|webp)$/.test(name)) fail(404, 'Not found');
        res.writeHead(302, { Location: `${SB_URL}/storage/v1/object/public/${BUCKET}/${name}`, 'Cache-Control': 'public, max-age=86400' });
        return res.end();
      }
      return sendFile(res, path.join(UP_DIR, name), 'public, max-age=604800, immutable');
    }
    if (pathname.startsWith('/p/')) return sendProductPage(req, res, pathname.slice(3));
    if (PAGES[pathname]) return sendFile(res, path.join(PUB_DIR, PAGES[pathname]));
    const f = path.join(PUB_DIR, path.normalize(pathname));
    if (!f.startsWith(PUB_DIR + path.sep)) fail(403, 'Forbidden');
    return sendFile(res, f);
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) sendJson(res, status, { error: status === 500 ? 'Server error' : e.message });
  }
});
loadDb().then(() => {
  server.listen(PORT, () => console.log(`${SITE_NAME} running on http://localhost:${PORT}  (data: ${USE_SB ? 'Supabase' : 'local files in ' + DATA_DIR}; admin password: ${ADMIN_PASSWORD === 'admin123' ? 'admin123 — CHANGE IT with ADMIN_PASSWORD' : 'set'})`));
}).catch(e => {
  console.error('Could not start:', e.message);
  process.exit(1);
});
