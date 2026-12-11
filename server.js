'use strict';
// OjaGo — multi-vendor marketplace MVP. Zero dependencies (Node 18+).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const DELIVERY_FEE = Number(process.env.DELIVERY_FEE || 1500);
const SITE_NAME = process.env.SITE_NAME || 'OjaGo';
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
let db = { users: [], vendors: [], products: [], orders: [], riders: [], sessions: {}, visits: {}, settings: {} };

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
function getAuth(req, want) {
  const t = req.headers['x-token'];
  if (!t) return null;
  const s = db.sessions[t];
  if (s) {
    if (Date.now() - s.at > 30 * 864e5) { delete db.sessions[t]; return null; }
    if (s.type === 'user') {
      const u = db.users.find(u => u.id === s.id);
      if (!u) return null;
      if (want === 'vendor') return u.vendorId ? { type: 'vendor', id: u.vendorId, userId: u.id } : null;
      if (want === 'rider') return u.riderId ? { type: 'rider', id: u.riderId, userId: u.id } : null;
      return { type: 'user', id: u.id };
    }
    return s;
  }
  return null;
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

const DEFAULT_PCT = 15;
const getPct = () => (db.settings && Number.isFinite(db.settings.serviceFeePercent) ? db.settings.serviceFeePercent : DEFAULT_PCT);
const getBank = () => (db.settings && db.settings.platformBank) || { bankName: '', accountNumber: '', accountName: '' };
const bankReady = () => { const b = getBank(); return !!(b.bankName && b.accountNumber && b.accountName); };
const normPhone = p => String(p || '').replace(/\D/g, '').slice(-10);
const FINAL = ['delivered', 'completed', 'cancelled'];
function riderPublic(r) { return r ? { name: r.name, phone: r.phone } : null; }
function vendorPublic(v) { return v ? { name: v.name, phone: v.phone, address: v.address } : null; }
function buyerView(o) {
  const v = db.vendors.find(v => v.id === o.vendorId) || {};
  const r = o.riderId && db.riders.find(r => r.id === o.riderId);
  const view = {
    code: o.code, status: o.status, method: o.method, items: o.items, subtotal: o.subtotal, serviceFee: o.serviceFee,
    deliveryFee: o.deliveryFee, total: o.total, note: o.note, buyerPaid: !!o.buyerPaid, vendorName: v.name,
    rider: riderPublic(r), history: o.history, createdAt: o.createdAt
  };
  if (o.status === 'awaiting_payment') view.payTo = getBank();
  if (o.method === 'pickup') view.pickupAddress = v.address || '';
  return view;
}
function restock(o) {
  o.items.forEach(it => { const p = db.products.find(p => p.id === it.productId); if (p && p.stock != null) p.stock += it.qty; });
}
function cancelOrder(o, doRestock) {
  if (doRestock) restock(o);
  setStatus(o, 'cancelled');
}
// When an order is finished the shop and (for delivery) the rider are owed money.
function settle(o) {
  if (db.ledger.some(e => e.orderId === o.id)) return;
  db.ledger.push({ id: uid(5), kind: 'vendor', ownerId: o.vendorId, orderId: o.id, code: o.code, amount: o.subtotal, at: now(), paidAt: null });
  if (o.method === 'delivery' && o.riderId && o.deliveryFee > 0) db.ledger.push({ id: uid(5), kind: 'rider', ownerId: o.riderId, orderId: o.id, code: o.code, amount: o.deliveryFee, at: now(), paidAt: null });
}
function balance(kind, id) {
  const es = db.ledger.filter(e => e.kind === kind && e.ownerId === id);
  const sum = a => a.reduce((x, e) => x + e.amount, 0);
  return { earned: sum(es), paid: sum(es.filter(e => e.paidAt)), owed: sum(es.filter(e => !e.paidAt)), entries: es.slice().reverse().slice(0, 100) };
}
function riderSelf(r) { const { passHash, token, ...rest } = r; return rest; }
function orderForRider(o) {
  const v = db.vendors.find(v => v.id === o.vendorId);
  return { id: o.id, code: o.code, status: o.status, items: o.items, buyer: o.buyer, riderNote: o.riderNote, note: o.note, deliveryFee: o.deliveryFee, riderId: o.riderId, vendor: vendorPublic(v), createdAt: o.createdAt };
}

route('GET', '/api/config', () => ({ siteName: SITE_NAME, deliveryFee: getFee(), serviceFeePercent: getPct(), ordersOpen: bankReady() }));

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

route('POST', '/api/orders', ({ auth, body, ip }) => {
  if (limited(ip, 'order', 20, 600000)) fail(429, 'Too many orders, try again later');
  if (!bankReady()) fail(503, 'Orders are not open yet. Please try again later.');
  const method = body.method === 'pickup' ? 'pickup' : 'delivery';
  const me = db.users.find(u => u.id === auth.id);
  const b = body.buyer || {};
  const buyer = { name: str(b.name, 80), phone: str(b.phone, 20), address: str(b.address, 240) };
  if (!buyer.name || buyer.phone.replace(/\D/g, '').length < 10) fail(400, 'Enter your name and a valid phone number');
  if (method === 'delivery' && buyer.address.length < 6) fail(400, 'Enter your delivery address');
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
  if (Object.keys(byVendor).length > 1) fail(400, 'Order from one shop at a time. Remove the items from the other shop.');
  const [vendorId, lines] = Object.entries(byVendor)[0];
  const subtotal = lines.reduce((a, l) => a + l.p.price * l.qty, 0);
  const serviceFee = Math.round(subtotal * getPct() / 100);
  const deliveryFee = method === 'delivery' ? getFee() : 0;
  const o = {
    id: uid(6), code: crypto.randomBytes(3).toString('hex').toUpperCase(), vendorId, userId: me.id, buyer, method,
    items: lines.map(l => ({ productId: l.p.id, name: l.p.name, price: l.p.price, qty: l.qty })),
    subtotal, serviceFee, deliveryFee, total: subtotal + serviceFee + deliveryFee,
    note: str(body.note, 200), riderNote: str(body.riderNote, 200), buyerPaid: false,
    status: 'awaiting_payment', riderId: null, src: str(body.src, 40).toLowerCase() || 'direct',
    createdAt: now(), history: [{ status: 'awaiting_payment', at: now() }]
  };
  lines.forEach(l => { if (l.p.stock != null) l.p.stock -= l.qty; });
  db.orders.push(o);
  save();
  return { order: buyerView(o) };
}, 'user');

route('POST', '/api/orders/:code/paid', ({ auth, params }) => {
  const o = db.orders.find(o => o.code === params.code.toUpperCase() && o.userId === auth.id);
  if (!o) fail(404, 'Order not found');
  if (o.status !== 'awaiting_payment') fail(400, 'This order is no longer waiting for payment');
  o.buyerPaid = true; o.buyerPaidAt = now();
  save();
  return { ok: true };
}, 'user');

// accounts: everyone signs up as a customer, then can also become a vendor or a rider
const userSelf = u => ({ id: u.id, name: u.name, email: u.email, phone: u.phone, address: u.address || '', isVendor: !!u.vendorId, isRider: !!u.riderId });
const bankFrom = bk => ({ bankName: str((bk || {}).bankName, 60), accountNumber: str((bk || {}).accountNumber, 20), accountName: str((bk || {}).accountName, 80) });
route('POST', '/api/user/signup', ({ body, ip }) => {
  if (limited(ip, 'auth', 10, 600000)) fail(429, 'Too many attempts, try again later');
  const name = str(body.name, 80), email = str(body.email, 120).toLowerCase(), phone = str(body.phone, 20), password = String(body.password || '');
  if (!name || !/^\S+@\S+\.\S+$/.test(email) || phone.replace(/\D/g, '').length < 10) fail(400, 'Enter your name, a valid email and phone number');
  if (password.length < 6) fail(400, 'Password must be at least 6 characters');
  if (db.users.some(u => u.email === email)) fail(409, 'This email is already registered. Log in instead.');
  if (db.users.some(u => normPhone(u.phone) === normPhone(phone))) fail(409, 'This phone number is already registered. Log in instead.');
  const u = { id: uid(6), name, email, phone, address: str(body.address, 240), passHash: hashPw(password), createdAt: now() };
  db.users.push(u); save();
  return { token: newSession('user', u.id), user: userSelf(u) };
});
route('POST', '/api/user/login', ({ body, ip }) => {
  if (limited(ip, 'auth', 10, 600000)) fail(429, 'Too many attempts, try again later');
  const id = str(body.login, 120).toLowerCase();
  const u = db.users.find(u => u.email === id || (id.replace(/\D/g, '').length >= 10 && normPhone(u.phone) === normPhone(id)));
  if (!u || !checkPw(String(body.password || ''), u.passHash)) fail(401, 'Wrong email/phone or password');
  return { token: newSession('user', u.id), user: userSelf(u) };
});
route('GET', '/api/user/me', ({ auth }) => {
  const u = db.users.find(u => u.id === auth.id);
  const v = u.vendorId && db.vendors.find(v => v.id === u.vendorId), r = u.riderId && db.riders.find(r => r.id === u.riderId);
  return { user: userSelf(u), vendor: v ? { name: v.name, approved: v.approved, suspended: v.suspended } : null, rider: r ? { approved: r.approved !== false, suspended: !!r.suspended } : null };
}, 'user');
route('POST', '/api/user/profile', ({ auth, body }) => {
  const u = db.users.find(u => u.id === auth.id);
  u.name = str(body.name, 80) || u.name; u.address = str(body.address, 240);
  save(); return { user: userSelf(u) };
}, 'user');
route('GET', '/api/user/orders', ({ auth }) => ({ orders: db.orders.filter(o => o.userId === auth.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 50).map(buyerView) }), 'user');
route('POST', '/api/user/become-vendor', ({ auth, body }) => {
  const u = db.users.find(u => u.id === auth.id);
  if (u.vendorId) fail(400, 'You already have a shop');
  const name = str(body.name, 80), bank = bankFrom(body.bank);
  if (!name) fail(400, 'Enter your shop name');
  if (!bank.bankName || !bank.accountNumber || !bank.accountName) fail(400, 'Bank details are required so we can pay you');
  let slug = slugify(name);
  if (db.vendors.some(v => v.slug === slug)) slug += '-' + uid(2);
  const v = { id: uid(6), slug, name, email: u.email, phone: u.phone, whatsapp: str(body.whatsapp, 20) || u.phone, address: str(body.address, 240), bank, approved: AUTO_APPROVE, suspended: false, createdAt: now() };
  db.vendors.push(v); u.vendorId = v.id; save();
  return { ok: true };
}, 'user');
route('POST', '/api/user/become-rider', ({ auth, body }) => {
  const u = db.users.find(u => u.id === auth.id);
  if (u.riderId) fail(400, 'You are already a rider');
  const bank = bankFrom(body.bank);
  if (!bank.bankName || !bank.accountNumber || !bank.accountName) fail(400, 'Bank details are required so we can pay you');
  const r = { id: uid(5), name: u.name, phone: u.phone, vehicle: str(body.vehicle, 40), area: str(body.area, 80), bank, approved: AUTO_APPROVE, suspended: false, active: true, createdAt: now() };
  db.riders.push(r); u.riderId = r.id; save();
  return { ok: true };
}, 'user');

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

route('GET', '/api/vendor/orders', ({ auth }) => ({ orders: db.orders.filter(o => o.vendorId === auth.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 200).map(o => ({ ...o, rider: riderPublic(db.riders.find(r => r.id === o.riderId)) })) }), 'vendor');
route('POST', '/api/vendor/orders/:id/status', ({ auth, params, body }) => {
  const o = db.orders.find(o => o.id === params.id && o.vendorId === auth.id);
  if (!o) fail(404, 'Order not found');
  const next = body.status;
  const ok = (next === 'accepted' && o.status === 'paid')
    || (next === 'ready' && o.status === 'accepted')
    || (next === 'completed' && o.status === 'ready' && o.method === 'pickup')
    || (next === 'cancelled' && ['paid', 'accepted'].includes(o.status));
  if (!ok) fail(400, 'That status change is not allowed');
  if (next === 'cancelled') cancelOrder(o, true);
  else setStatus(o, next);
  if (next === 'completed') settle(o);
  save();
  return { order: o };
}, 'vendor');
route('GET', '/api/vendor/earnings', ({ auth }) => ({ earnings: balance('vendor', auth.id) }), 'vendor');


// admin
route('POST', '/api/admin/login', ({ body, ip }) => {
  if (limited(ip, 'auth', 10, 600000)) fail(429, 'Too many attempts, try again later');
  const a = Buffer.from(String(body.password || '')), b = Buffer.from(ADMIN_PASSWORD);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) fail(401, 'Wrong password');
  return { token: newSession('admin', 'admin') };
});
route('GET', '/api/admin/overview', () => {
  const done = db.orders.filter(o => ['delivered', 'completed'].includes(o.status));
  const sources = {};
  Object.entries(db.visits).forEach(([s, n]) => { sources[s] = { visits: n, orders: 0 }; });
  db.orders.forEach(o => { (sources[o.src] ||= { visits: 0, orders: 0 }).orders++; });
  const owed = k => db.ledger.filter(e => e.kind === k && !e.paidAt).reduce((a, e) => a + e.amount, 0);
  return {
    stats: {
      vendors: db.vendors.length, pendingVendors: db.vendors.filter(v => !v.approved).length,
      riders: db.riders.length, pendingRiders: db.riders.filter(r => r.approved === false).length,
      products: db.products.length, orders: db.orders.length, completed: done.length,
      awaitingConfirm: db.orders.filter(o => o.status === 'awaiting_payment' && o.buyerPaid).length,
      sales: done.reduce((a, o) => a + o.subtotal, 0), serviceFees: done.reduce((a, o) => a + o.serviceFee, 0),
      deliveryFees: done.reduce((a, o) => a + o.deliveryFee, 0), owedVendors: owed('vendor'), owedRiders: owed('rider')
    },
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
route('GET', '/api/admin/orders', () => ({ orders: db.orders.map(o => ({ ...o, vendor: vendorPublic(db.vendors.find(v => v.id === o.vendorId)), rider: riderPublic(db.riders.find(r => r.id === o.riderId)) })).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 300) }), 'admin');
route('POST', '/api/admin/orders/:id/confirm', ({ params }) => {
  const o = db.orders.find(o => o.id === params.id);
  if (!o) fail(404, 'Order not found');
  if (o.status !== 'awaiting_payment') fail(400, 'This order is not waiting for payment');
  o.buyerPaid = true; setStatus(o, 'paid'); save();
  return { order: o };
}, 'admin');
route('POST', '/api/admin/orders/:id/cancel', ({ params }) => {
  const o = db.orders.find(o => o.id === params.id);
  if (!o) fail(404, 'Order not found');
  if (FINAL.includes(o.status)) fail(400, 'This order is already finished');
  if (o.status === 'picked_up') fail(400, 'The rider already has this order');
  cancelOrder(o, true); save();
  return { order: o };
}, 'admin');
route('GET', '/api/admin/settings', () => ({ deliveryFee: getFee(), serviceFeePercent: getPct(), platformBank: getBank() }), 'admin');
route('POST', '/api/admin/settings', ({ body }) => {
  const s = (db.settings ||= {});
  if (body.deliveryFee !== undefined) {
    const fee = Number(body.deliveryFee);
    if (body.deliveryFee === '' || body.deliveryFee === null || !Number.isInteger(fee) || fee < 0 || fee > 1000000) fail(400, 'Enter the delivery fee as a whole number of naira, from 0 to 1,000,000');
    s.deliveryFee = fee;
  }
  if (body.serviceFeePercent !== undefined) {
    const pct = Number(body.serviceFeePercent);
    if (body.serviceFeePercent === '' || body.serviceFeePercent === null || !Number.isFinite(pct) || pct < 0 || pct > 50) fail(400, 'Enter the service fee as a percent from 0 to 50');
    s.serviceFeePercent = Math.round(pct * 100) / 100;
  }
  if (body.platformBank) {
    const bk = body.platformBank;
    s.platformBank = { bankName: str(bk.bankName, 60), accountNumber: str(bk.accountNumber, 20), accountName: str(bk.accountName, 80) };
  }
  save();
  return { deliveryFee: getFee(), serviceFeePercent: getPct(), platformBank: getBank() };
}, 'admin');

route('POST', '/api/admin/reset', ({ req, body }) => {
  if (body.confirm !== 'DELETE') fail(400, 'Type DELETE to confirm');
  const keep = req.headers['x-token'], me = db.sessions[keep];
  db.users = []; db.vendors = []; db.products = []; db.orders = []; db.riders = []; db.ledger = []; db.visits = {};
  db.sessions = me ? { [keep]: me } : {};
  save();
  return { ok: true };
}, 'admin');
route('GET', '/api/admin/riders', () => ({ riders: db.riders.map(r => ({ ...riderSelf(r), owed: balance('rider', r.id).owed })) }), 'admin');
route('POST', '/api/admin/riders/:id', ({ params, body }) => {
  const r = db.riders.find(r => r.id === params.id);
  if (!r) fail(404, 'Rider not found');
  if (typeof body.approved === 'boolean') r.approved = body.approved;
  if (typeof body.suspended === 'boolean') r.suspended = body.suspended;
  save(); return { rider: riderSelf(r) };
}, 'admin');

route('GET', '/api/admin/payouts', () => {
  const rows = [];
  db.vendors.forEach(v => { const b = balance('vendor', v.id); if (b.earned) rows.push({ kind: 'vendor', id: v.id, name: v.name, phone: v.phone, bank: v.bank, earned: b.earned, paid: b.paid, owed: b.owed }); });
  db.riders.forEach(r => { const b = balance('rider', r.id); if (b.earned) rows.push({ kind: 'rider', id: r.id, name: r.name, phone: r.phone, bank: r.bank, earned: b.earned, paid: b.paid, owed: b.owed }); });
  return { payouts: rows.sort((a, b) => b.owed - a.owed) };
}, 'admin');
route('POST', '/api/admin/payouts/pay', ({ body }) => {
  if (!['vendor', 'rider'].includes(body.kind)) fail(400, 'Invalid payout');
  const es = db.ledger.filter(e => e.kind === body.kind && e.ownerId === body.id && !e.paidAt);
  if (!es.length) fail(400, 'Nothing is owed');
  const at = now(); es.forEach(e => { e.paidAt = at; });
  save();
  return { paid: es.reduce((a, e) => a + e.amount, 0) };
}, 'admin');

// rider
function liveRider(auth) {
  const r = db.riders.find(r => r.id === auth.id);
  if (!r || r.suspended) fail(403, 'Your rider account is suspended');
  return r;
}
function approvedRider(auth) {
  const r = liveRider(auth);
  if (r.approved === false) fail(403, 'Your account is waiting for approval');
  return r;
}
route('GET', '/api/rider/me', ({ auth }) => ({ rider: riderSelf(liveRider(auth)) }), 'rider');
route('GET', '/api/rider/available', ({ auth }) => {
  approvedRider(auth);
  const list = db.orders.filter(o => o.method === 'delivery' && !o.riderId && ['accepted', 'ready'].includes(o.status))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map(orderForRider);
  return { orders: list };
}, 'rider');
route('GET', '/api/rider/orders', ({ auth }) => {
  const r = liveRider(auth);
  const orders = db.orders.filter(o => o.riderId === auth.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 60).map(orderForRider);
  return { rider: riderSelf(r), orders };
}, 'rider');
route('POST', '/api/rider/orders/:id/claim', ({ auth, params }) => {
  approvedRider(auth);
  const o = db.orders.find(o => o.id === params.id);
  if (!o || o.method !== 'delivery') fail(404, 'Order not found');
  if (o.riderId || !['accepted', 'ready'].includes(o.status)) fail(409, 'Sorry, another rider already took this order');
  const busy = db.orders.filter(x => x.riderId === auth.id && ['accepted', 'ready', 'picked_up'].includes(x.status)).length;
  if (busy >= 3) fail(400, 'Finish your current deliveries before taking more');
  o.riderId = auth.id; o.history.push({ status: 'rider_assigned', at: now() });
  save();
  return { order: orderForRider(o) };
}, 'rider');
route('POST', '/api/rider/orders/:id/status', ({ auth, params, body }) => {
  approvedRider(auth);
  const o = db.orders.find(o => o.id === params.id && o.riderId === auth.id);
  if (!o) fail(404, 'Order not found');
  const ok = (body.status === 'picked_up' && o.status === 'ready') || (body.status === 'delivered' && o.status === 'picked_up');
  if (!ok) fail(400, o.status === 'accepted' && body.status === 'picked_up' ? 'The shop is still preparing this order' : 'That status change is not allowed');
  setStatus(o, body.status);
  if (body.status === 'delivered') settle(o);
  save();
  return { order: orderForRider(o) };
}, 'rider');
route('GET', '/api/rider/earnings', ({ auth }) => { liveRider(auth); return { earnings: balance('rider', auth.id) }; }, 'rider');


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
        if (r.auth) { auth = getAuth(req, r.auth); if (!auth || auth.type !== r.auth) fail(401, 'Please log in'); }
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
  db.ledger = db.ledger || [];
  db.settings = db.settings || {};
  db.users = db.users || [];
  // Older shops and riders get a login account automatically, with the same password.
  let migrated = false;
  for (const v of db.vendors) if (v.passHash && !db.users.some(u => u.vendorId === v.id)) {
    const dupe = db.users.find(u => u.email === v.email);
    if (dupe) { dupe.vendorId = v.id; } else db.users.push({ id: uid(6), name: v.name, email: v.email, phone: v.phone, address: v.address || '', passHash: v.passHash, vendorId: v.id, createdAt: v.createdAt || now() });
    delete v.passHash; migrated = true;
  }
  for (const r of db.riders) if (r.passHash && !db.users.some(u => u.riderId === r.id)) {
    const dupe = db.users.find(u => normPhone(u.phone) === normPhone(r.phone));
    if (dupe) dupe.riderId = r.id; else db.users.push({ id: uid(6), name: r.name, email: null, phone: r.phone, address: '', passHash: r.passHash, riderId: r.id, createdAt: r.createdAt || now() });
    delete r.passHash; migrated = true;
  }
  if (migrated) save();
  server.listen(PORT, () => console.log(`${SITE_NAME} running on http://localhost:${PORT}  (data: ${USE_SB ? 'Supabase' : 'local files in ' + DATA_DIR}; admin password: ${ADMIN_PASSWORD === 'admin123' ? 'admin123 — CHANGE IT with ADMIN_PASSWORD' : 'set'})`));
}).catch(e => {
  console.error('Could not start:', e.message);
  process.exit(1);
});
