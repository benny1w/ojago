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
let db = { support: [], push: [], users: [], vendors: [], products: [], orders: [], riders: [], sessions: {}, visits: {}, settings: {} };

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
  return { id: p.id, name: p.name, description: p.description, price: p.price, category: p.category, images: p.images, stock: p.stock, featured: !!p.featured, vendorId: v.id, vendorName: v.name, vendorSlug: v.slug, open: isOpen(v), rating: ratingOf('shop', v.id) };
}
// Ratings: one rating per finished order. Averages are cached until a new rating arrives.
let ratingCache = null;
function ratingMap() {
  if (ratingCache) return ratingCache;
  const m = { shop: {}, rider: {} };
  const add = (g, id, n) => { if (!id || !n) return; const e = (g[id] ||= { sum: 0, count: 0 }); e.sum += n; e.count++; };
  (db.ratings || []).forEach(r => { add(m.shop, r.vendorId, r.shop); add(m.rider, r.riderId, r.rider); });
  return (ratingCache = m);
}
const ratingOf = (kind, id) => { const e = ratingMap()[kind][id]; return e ? { avg: Math.round(e.sum / e.count * 10) / 10, count: e.count } : null; };
function vendorSelf(v) { const { passHash, ...rest } = v; return { ...rest, rating: ratingOf('shop', v.id) }; }
function setStatus(o, status) {
  o.status = status; o.history.push({ status, at: now() });
  if (status === 'cancelled' && o.starsUsed && !o.starsRefunded) { const u = db.users.find(u => u.id === o.userId); if (u) { u.stars = (u.stars || 0) + o.starsUsed; o.starsRefunded = true; } }
  onStatus(o, status);
}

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

const getPerKm = () => (db.settings && Number.isFinite(db.settings.perKm) ? db.settings.perKm : 100);
const validCoord = (lat, lng) => Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);
function readCoords(c) { if (!c) return null; const lat = Number(c.lat), lng = Number(c.lng); return validCoord(lat, lng) ? { lat, lng } : null; }
function haversine(a, b) {
  const R = 6371, rad = x => x * Math.PI / 180, dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
// Delivery fee = base fee + price per km x road distance (straight line x 1.3). Rounded up to the next 50.
function quoteFor(v, coords) {
  const base = getFee();
  if (!(v && validCoord(v.lat, v.lng))) return { fee: base, km: null };
  if (!coords) return { needLocation: true, fee: base, km: null };
  const km = Math.round(haversine({ lat: v.lat, lng: v.lng }, coords) * 1.3 * 10) / 10;
  if (km > 150) return { tooFar: true, fee: getFee(), km };
  return { fee: Math.min(100000, Math.ceil((base + getPerKm() * km) / 50) * 50), km };
}
// Open/closed: a manual switch plus optional daily hours, in Nigerian time (UTC+1).
function isOpen(v) {
  if (!v || v.open === false) return false;
  const h = v.hours;
  if (h && /^\d\d:\d\d$/.test(h.from || '') && /^\d\d:\d\d$/.test(h.to || '')) {
    const d = new Date(Date.now() + 3600e3), m = d.getUTCHours() * 60 + d.getUTCMinutes();
    const f = parseInt(h.from) * 60 + parseInt(h.from.slice(3)), t = parseInt(h.to) * 60 + parseInt(h.to.slice(3));
    return f <= t ? m >= f && m < t : m >= f || m < t;
  }
  return true;
}
const hoursText = v => (v && v.hours && v.hours.from && v.hours.to ? ` Opening hours: ${v.hours.from} to ${v.hours.to}.` : '');
const DEFAULT_PCT = 15;
// Stars (loyalty points): earn on finished orders of at least a minimum item total, spend a set number for money off. All editable in Admin > Settings.
function getStars() {
  const s = db.settings || {}, n = (k, d) => (Number.isInteger(s[k]) ? s[k] : d);
  const r = { minOrder: n('starsMinOrder', 3000), perOrder: n('starsPerOrder', 1), redeemAt: n('starsRedeemAt', 10), value: n('starsValue', 500) };
  r.on = r.perOrder > 0 && r.redeemAt > 0 && r.value > 0;
  return r;
}
const getPct = () => (db.settings && Number.isFinite(db.settings.serviceFeePercent) ? db.settings.serviceFeePercent : DEFAULT_PCT);
const getBank = () => (db.settings && db.settings.platformBank) || { bankName: '', accountNumber: '', accountName: '' };
const bankReady = () => { const b = getBank(); return !!(b.bankName && b.accountNumber && b.accountName); };
const normPhone = p => String(p || '').replace(/\D/g, '').slice(-10);
const naira = n => '₦' + Number(n || 0).toLocaleString('en-NG');
const FINAL = ['delivered', 'completed', 'cancelled'];
function riderPublic(r) { return r ? { name: r.name, phone: r.phone, vehicle: r.vehicle || '' } : null; }
function vendorPublic(v) { return v ? { name: v.name, phone: v.phone, address: v.address, lat: v.lat ?? null, lng: v.lng ?? null } : null; }
function buyerView(o) {
  const v = db.vendors.find(v => v.id === o.vendorId) || {};
  const r = o.riderId && db.riders.find(r => r.id === o.riderId);
  const view = {
    code: o.code, vendorId: o.vendorId, status: o.status, method: o.method, items: o.items, subtotal: o.subtotal, serviceFee: o.serviceFee,
    deliveryFee: o.deliveryFee, distanceKm: o.distanceKm ?? null, total: o.total, note: o.note, buyerPaid: !!o.buyerPaid, vendorName: v.name,
    discount: o.discount || 0, starsUsed: o.starsUsed || 0, starsEarned: o.starsEarned || 0, rated: !!o.rated,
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
  const st = getStars(), bu = db.users.find(u => u.id === o.userId);
  if (bu && st.perOrder > 0 && !o.starsEarned && o.subtotal >= st.minOrder) {
    o.starsEarned = st.perOrder; bu.stars = (bu.stars || 0) + st.perOrder;
    notify('u:' + bu.id, `You earned ${st.perOrder} star${st.perOrder > 1 ? 's' : ''} ⭐`, `You now have ${bu.stars} stars.`, '/');
  }
  db.ledger.push({ id: uid(5), kind: 'vendor', ownerId: o.vendorId, orderId: o.id, code: o.code, amount: o.subtotal, at: now(), paidAt: null });
  if (o.method === 'delivery' && o.riderId && o.deliveryFee > 0) db.ledger.push({ id: uid(5), kind: 'rider', ownerId: o.riderId, orderId: o.id, code: o.code, amount: o.deliveryFee, at: now(), paidAt: null });
}
function balance(kind, id) {
  const es = db.ledger.filter(e => e.kind === kind && e.ownerId === id);
  const sum = a => a.reduce((x, e) => x + e.amount, 0);
  return { earned: sum(es), paid: sum(es.filter(e => e.paidAt)), owed: sum(es.filter(e => !e.paidAt)), entries: es.slice().reverse().slice(0, 100) };
}
function riderSelf(r) { const { passHash, token, ...rest } = r; return { ...rest, rating: ratingOf('rider', r.id) }; }
function orderForRider(o) {
  const v = db.vendors.find(v => v.id === o.vendorId);
  return { id: o.id, code: o.code, status: o.status, items: o.items, buyer: o.riderId ? o.buyer : { name: (o.buyer.name || '').split(' ')[0], address: o.buyer.address, lat: o.buyer.lat, lng: o.buyer.lng }, riderNote: o.riderNote, note: o.note, deliveryFee: o.deliveryFee, riderId: o.riderId, vendor: vendorPublic(v), createdAt: o.createdAt };
}

route('GET', '/api/config', () => ({ siteName: SITE_NAME, googleKey: (db.settings || {}).googleKey || process.env.GOOGLE_MAPS_KEY || '', geoapifyKey: (db.settings || {}).geoapifyKey || process.env.GEOAPIFY_KEY || '', supportWhatsapp: (db.settings || {}).supportWhatsapp || '', deliveryFee: getFee(), perKm: getPerKm(), serviceFeePercent: getPct(), ordersOpen: bankReady(), stars: getStars() }));

route('GET', '/api/products', ({ query }) => {
  const words = (query.q || '').toLowerCase().split(/\s+/).filter(Boolean), cat = query.cat || '', vendor = query.vendor || '';
  const vname = id => ((db.vendors.find(v => v.id === id) || {}).name || '');
  // Every word typed must appear in the product name, description, category or the shop name.
  const hay = p => (p.name + ' ' + p.description + ' ' + p.category + ' ' + vname(p.vendorId)).toLowerCase();
  const live = db.products.filter(p => p.active && approvedVendor(p.vendorId));
  const list = live
    .filter(p => !cat || p.category === cat)
    .filter(p => !words.length || words.every(w => hay(p).includes(w)))
    .filter(p => !vendor || db.vendors.find(v => v.id === p.vendorId).slug === vendor)
    .sort((a, b) => (b.featured ? 1 : 0) - (a.featured ? 1 : 0) || b.createdAt.localeCompare(a.createdAt))
    .slice(0, 200);
  // Shops whose name matches the search, so people can open a shop and see everything it sells.
  const shops = words.length ? db.vendors.filter(v => approvedVendor(v.id) && words.every(w => (v.name + ' ' + (v.address || '')).toLowerCase().includes(w)) && live.some(p => p.vendorId === v.id))
    .slice(0, 8).map(v => ({ name: v.name, slug: v.slug, open: isOpen(v), count: live.filter(p => p.vendorId === v.id).length, rating: ratingOf('shop', v.id) })) : [];
  return { products: list.map(pubProduct), shops };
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
  const shop = db.vendors.find(v => v.id === vendorId);
  if (!isOpen(shop)) fail(400, `${shop.name} is closed right now.` + hoursText(shop));
  const coords = readCoords(body.coords);
  let deliveryFee = 0, distanceKm = null;
  if (method === 'delivery') {
    const q = quoteFor(shop, coords);
    if (q.needLocation) fail(400, 'Tap "Use my location" so we can work out the delivery fee.');
    if (q.tooFar) fail(400, `That address is ${q.km} km from the shop, which is too far. Check your delivery address and pin.`);
    deliveryFee = q.fee; distanceKm = q.km;
  }
  const subtotal = lines.reduce((a, l) => a + l.p.price * l.qty, 0);
  const serviceFee = Math.round(subtotal * getPct() / 100);
  // Stars: the platform pays for the discount. The shop still earns the full item price.
  let discount = 0, starsUsed = 0;
  if (body.useStars) {
    const st = getStars();
    if (!st.on) fail(400, 'Stars are not available right now');
    if ((me.stars || 0) < st.redeemAt) fail(400, `You need ${st.redeemAt} stars to use them. You have ${me.stars || 0}.`);
    discount = Math.min(st.value, subtotal); starsUsed = st.redeemAt; me.stars -= starsUsed;
  }
  const o = {
    id: uid(6), code: crypto.randomBytes(3).toString('hex').toUpperCase(), vendorId, userId: me.id, buyer: { ...buyer, ...(coords && method === 'delivery' ? coords : {}) }, distanceKm, method,
    items: lines.map(l => ({ productId: l.p.id, name: l.p.name, price: l.p.price, qty: l.qty })),
    subtotal, serviceFee, deliveryFee, discount, starsUsed, total: subtotal + serviceFee + deliveryFee - discount,
    note: str(body.note, 200), riderNote: str(body.riderNote, 200), buyerPaid: false,
    status: 'awaiting_payment', riderId: null, src: str(body.src, 40).toLowerCase() || 'direct',
    createdAt: now(), history: [{ status: 'awaiting_payment', at: now() }]
  };
  lines.forEach(l => { if (l.p.stock != null) l.p.stock -= l.qty; });
  db.orders.push(o);
  save();
  return { order: buyerView(o) };
}, 'user');

route('POST', '/api/user/orders/:code/rate', ({ auth, params, body }) => {
  const o = db.orders.find(o => o.code === params.code.toUpperCase() && o.userId === auth.id);
  if (!o) fail(404, 'Order not found');
  if (!['delivered', 'completed'].includes(o.status)) fail(400, 'You can rate an order after it is finished');
  if (o.rated) fail(400, 'You already rated this order');
  const star = x => { const n = parseInt(x, 10); return n >= 1 && n <= 5 ? n : 0; };
  const shop = star(body.shop); if (!shop) fail(400, 'Pick 1 to 5 stars for the shop');
  const rider = o.method === 'delivery' && o.riderId ? star(body.rider) : 0;
  const u = db.users.find(u => u.id === auth.id);
  db.ratings.push({ id: uid(5), orderId: o.id, code: o.code, userId: u.id, by: (u.name || '').split(' ')[0], vendorId: o.vendorId, riderId: rider ? o.riderId : null, shop, rider: rider || null, comment: str(body.comment, 300), at: now() });
  o.rated = true; ratingCache = null; save();
  return { ok: true };
}, 'user');
route('GET', '/api/vendor/reviews', ({ auth }) => ({ rating: ratingOf('shop', auth.id), reviews: db.ratings.filter(r => r.vendorId === auth.id).slice(-20).reverse().map(r => ({ stars: r.shop, comment: r.comment, by: r.by, at: r.at })) }), 'vendor');
route('POST', '/api/orders/:code/paid', ({ auth, params }) => {
  const o = db.orders.find(o => o.code === params.code.toUpperCase() && o.userId === auth.id);
  if (!o) fail(404, 'Order not found');
  if (o.status !== 'awaiting_payment') fail(400, 'This order is no longer waiting for payment');
  o.buyerPaid = true; o.buyerPaidAt = now();
  save();
  notify('admin', 'Payment to confirm', `Order #${o.code}: buyer says they paid ${naira(o.total)}. Check your bank.`, '/admin');
  return { ok: true };
}, 'user');

// accounts: everyone signs up as a customer, then can also become a vendor or a rider
const userSelf = u => ({ id: u.id, name: u.name, email: u.email, phone: u.phone, address: u.address || '', addresses: u.addresses || [], isVendor: !!u.vendorId, isRider: !!u.riderId, stars: u.stars || 0 });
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
  return { user: userSelf(u), supportUnread: db.support.filter(m => m.userId === u.id && m.from === 'admin' && !m.seen).length, vendor: v ? { name: v.name, approved: v.approved, suspended: v.suspended } : null, rider: r ? { approved: r.approved !== false, suspended: !!r.suspended } : null };
}, 'user');
route('POST', '/api/user/profile', ({ auth, body }) => {
  const u = db.users.find(u => u.id === auth.id);
  u.name = str(body.name, 80) || u.name; u.address = str(body.address, 240);
  save(); return { user: userSelf(u) };
}, 'user');
route('POST', '/api/user/addresses', ({ auth, body }) => {
  const u = db.users.find(u => u.id === auth.id);
  const text = str(body.text, 240), label = ['Home', 'Work', 'School', 'Other'].includes(body.label) ? body.label : 'Other', c = readCoords(body);
  if (text.length < 4) fail(400, 'Enter the address');
  u.addresses = u.addresses || [];
  const old = u.addresses.find(a => a.text.toLowerCase() === text.toLowerCase() && a.label === label);
  if (old) { if (c) { old.lat = c.lat; old.lng = c.lng; } }
  else u.addresses.unshift({ id: uid(4), label, text, lat: c ? c.lat : null, lng: c ? c.lng : null });
  u.addresses = u.addresses.slice(0, 10);
  save(); return { addresses: u.addresses };
}, 'user');
route('DELETE', '/api/user/addresses/:id', ({ auth, params }) => {
  const u = db.users.find(u => u.id === auth.id);
  u.addresses = (u.addresses || []).filter(a => a.id !== params.id);
  save(); return { addresses: u.addresses };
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
  notify('admin', 'New vendor', `${name} wants to sell. Approve in Admin.`, '/admin');
  return { ok: true };
}, 'user');
route('POST', '/api/user/become-rider', ({ auth, body }) => {
  const u = db.users.find(u => u.id === auth.id);
  if (u.riderId) fail(400, 'You are already a rider');
  const bank = bankFrom(body.bank);
  if (!bank.bankName || !bank.accountNumber || !bank.accountName) fail(400, 'Bank details are required so we can pay you');
  const r = { id: uid(5), name: u.name, phone: u.phone, vehicle: str(body.vehicle, 40), area: str(body.area, 80), bank, approved: AUTO_APPROVE, suspended: false, active: true, createdAt: now() };
  db.riders.push(r); u.riderId = r.id; save();
  notify('admin', 'New rider', `${u.name} wants to ride. Approve in Admin.`, '/admin');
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
  if (typeof body.open === 'boolean') v.open = body.open;
  if (body.hours !== undefined) {
    const f = str((body.hours || {}).from, 5), t = str((body.hours || {}).to, 5);
    v.hours = /^\d\d:\d\d$/.test(f) && /^\d\d:\d\d$/.test(t) ? { from: f, to: t } : null;
  }
  if (body.location !== undefined) { const c = readCoords(body.location); if (body.location && !c) fail(400, 'Could not read that location'); v.lat = c ? c.lat : null; v.lng = c ? c.lng : null; }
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
function dailyStats() {
  const days = [];
  for (let i = 13; i >= 0; i--) { const d = new Date(Date.now() + 3600e3 - i * 864e5); days.push({ day: d.toISOString().slice(0, 10), orders: 0, sales: 0 }); }
  db.orders.forEach(o => {
    if (o.status === 'cancelled') return;
    const k = new Date(new Date(o.createdAt).getTime() + 3600e3).toISOString().slice(0, 10), d = days.find(x => x.day === k);
    if (d) { d.orders++; d.sales += o.total; }
  });
  return days;
}
function topShops() {
  const m = {};
  db.orders.filter(o => ['delivered', 'completed'].includes(o.status)).forEach(o => {
    const e = (m[o.vendorId] ||= { orders: 0, sales: 0, serviceFees: 0 });
    e.orders++; e.sales += o.subtotal; e.serviceFees += o.serviceFee;
  });
  return Object.entries(m).map(([id, e]) => ({ id, name: (db.vendors.find(v => v.id === id) || {}).name || '?', ...e })).sort((a, b) => b.sales - a.sales).slice(0, 10);
}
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
      sales: done.reduce((a, o) => a + o.subtotal, 0), serviceFees: done.reduce((a, o) => a + o.serviceFee, 0), discounts: done.reduce((a, o) => a + (o.discount || 0), 0),
      deliveryFees: done.reduce((a, o) => a + o.deliveryFee, 0), owedVendors: owed('vendor'), owedRiders: owed('rider'),
      supportUnread: db.support.filter(m => m.from === 'user' && !m.seen).length,
      resetRequests: db.users.filter(u => u.resetRequestedAt && !u.resetDoneAt).length
    },
    sources, daily: dailyStats(), topShops: topShops()
  };
}, 'admin');
route('GET', '/api/admin/vendors', () => ({ vendors: db.vendors.map(v => ({ ...vendorSelf(v), productCount: db.products.filter(p => p.vendorId === v.id).length, orderCount: db.orders.filter(o => o.vendorId === v.id).length })) }), 'admin');
route('POST', '/api/admin/vendors/:id', ({ params, body }) => {
  const v = db.vendors.find(v => v.id === params.id);
  if (!v) fail(404, 'Vendor not found');
  const wasA = v.approved, wasS = v.suspended;
  if (typeof body.approved === 'boolean') v.approved = body.approved;
  if (typeof body.suspended === 'boolean') v.suspended = body.suspended;
  save();
  const vu = db.users.find(u => u.vendorId === v.id);
  if (vu) {
    if (!wasS && v.suspended) notify('u:' + vu.id, 'Shop suspended', 'Your shop has been suspended. Your products are hidden. Contact support.', '/vendor');
    else if (wasS && !v.suspended) notify('u:' + vu.id, 'Shop active again', 'Your shop is active again and your products are back on the store.', '/vendor');
    else if (!wasA && v.approved) notify('u:' + vu.id, 'Shop approved', 'Your shop is approved. Your products are now on the store.', '/vendor');
  }
  return { vendor: vendorSelf(v) };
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
route('GET', '/api/admin/settings', () => ({ deliveryFee: getFee(), perKm: getPerKm(), serviceFeePercent: getPct(), platformBank: getBank(), supportWhatsapp: (db.settings || {}).supportWhatsapp || '', googleKey: (db.settings || {}).googleKey || '', geoapifyKey: (db.settings || {}).geoapifyKey || '', stars: getStars() }), 'admin');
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
  if (body.perKm !== undefined) {
    const k = Number(body.perKm);
    if (body.perKm === '' || body.perKm === null || !Number.isInteger(k) || k < 0 || k > 5000) fail(400, 'Enter the price per km as a whole number of naira, from 0 to 5,000');
    s.perKm = k;
  }
  if (body.supportWhatsapp !== undefined) s.supportWhatsapp = str(body.supportWhatsapp, 20);
  if (body.googleKey !== undefined) {
    const k = str(body.googleKey, 100);
    if (k && !/^[A-Za-z0-9_-]{20,}$/.test(k)) fail(400, 'That does not look like a Google API key. It is a long string that usually starts with AIza.');
    s.googleKey = k;
  }
  if (body.geoapifyKey !== undefined) {
    const k = str(body.geoapifyKey, 100);
    if (k && !/^[A-Za-z0-9_-]{16,}$/.test(k)) fail(400, 'That does not look like a Geoapify key. It is a long string of letters and numbers.');
    s.geoapifyKey = k;
  }
  if (body.stars) {
    const chk = (v, min, max, label) => { const n = Number(v); if (v === '' || v === null || !Number.isInteger(n) || n < min || n > max) fail(400, `${label} must be a whole number from ${min} to ${max}`); return n; };
    s.starsMinOrder = chk(body.stars.minOrder, 0, 1000000, 'Minimum order');
    s.starsPerOrder = chk(body.stars.perOrder, 0, 100, 'Stars per order');
    s.starsRedeemAt = chk(body.stars.redeemAt, 1, 1000, 'Stars needed');
    s.starsValue = chk(body.stars.value, 0, 100000, 'Naira off');
  }
  if (body.platformBank) {
    const bk = body.platformBank;
    s.platformBank = { bankName: str(bk.bankName, 60), accountNumber: str(bk.accountNumber, 20), accountName: str(bk.accountName, 80) };
  }
  save();
  return { deliveryFee: getFee(), perKm: getPerKm(), serviceFeePercent: getPct(), platformBank: getBank(), supportWhatsapp: s.supportWhatsapp || '', googleKey: s.googleKey || '', geoapifyKey: s.geoapifyKey || '', stars: getStars() };
}, 'admin');

route('POST', '/api/admin/reset', ({ req, body }) => {
  if (body.confirm !== 'DELETE') fail(400, 'Type DELETE to confirm');
  const keep = req.headers['x-token'], me = db.sessions[keep];
  db.support = []; db.push = []; db.users = []; db.vendors = []; db.products = []; db.orders = []; db.riders = []; db.ledger = []; db.ratings = []; ratingCache = null; db.visits = {};
  db.sessions = me ? { [keep]: me } : {};
  save();
  return { ok: true };
}, 'admin');
route('GET', '/api/admin/riders', () => ({ riders: db.riders.map(r => ({ ...riderSelf(r), owed: balance('rider', r.id).owed })) }), 'admin');
route('POST', '/api/admin/riders/:id', ({ params, body }) => {
  const r = db.riders.find(r => r.id === params.id);
  if (!r) fail(404, 'Rider not found');
  const wasA = r.approved, wasS = r.suspended;
  if (typeof body.approved === 'boolean') r.approved = body.approved;
  if (typeof body.suspended === 'boolean') r.suspended = body.suspended;
  save();
  const ru = db.users.find(u => u.riderId === r.id);
  if (ru) {
    if (!wasS && r.suspended) notify('u:' + ru.id, 'Rider account suspended', 'Your rider account has been suspended. Contact support.', '/rider');
    else if (wasS && !r.suspended) notify('u:' + ru.id, 'Rider account active again', 'You can accept deliveries again.', '/rider');
    else if (wasA === false && r.approved) notify('u:' + ru.id, 'Rider account approved', 'You can now accept deliveries.', '/rider');
  }
  return { rider: riderSelf(r) };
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
  { const rr = db.riders.find(r => r.id === auth.id); notify('u:' + o.userId, 'Rider on the way to the shop', `${rr.name} will deliver order #${o.code}.`, '/'); const vu = db.users.find(u => u.vendorId === o.vendorId); if (vu) notify('u:' + vu.id, 'Rider assigned', `${rr.name} will collect order #${o.code}.`, '/vendor'); }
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


// ---------- alerts: phone push (works when the page is closed, after the app is installed) ----------
const b64u = b => Buffer.from(b).toString('base64url');
function vapid() {
  const st = (db.settings ||= {});
  if (!st.vapid) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const j = publicKey.export({ format: 'jwk' });
    st.vapid = { pub: Buffer.concat([Buffer.from([4]), Buffer.from(j.x, 'base64url'), Buffer.from(j.y, 'base64url')]).toString('base64url'), priv: privateKey.export({ format: 'jwk' }) };
    save();
  }
  return st.vapid;
}
// Sends an empty "wake up" push. The service worker then asks /api/push/pending for the text.
async function pushOne(sub) {
  const k = vapid(), u = new URL(sub.endpoint);
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const pay = b64u(JSON.stringify({ aud: u.origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'mailto:' + (process.env.VAPID_EMAIL || 'support@ojago.app') }));
  const sig = crypto.sign('sha256', Buffer.from(head + '.' + pay), { key: crypto.createPrivateKey({ key: k.priv, format: 'jwk' }), dsaEncoding: 'ieee-p1363' });
  const r = await fetch(sub.endpoint, { method: 'POST', headers: { Authorization: `vapid t=${head}.${pay}.${b64u(sig)}, k=${k.pub}`, TTL: '86400', Urgency: 'high' }, signal: AbortSignal.timeout(10000) });
  return r.status === 404 || r.status === 410 ? 'gone' : r.ok;
}
function notify(owner, title, body, url) {
  const subs = db.push.filter(s => s.owner === owner);
  if (!subs.length) return;
  subs.forEach(sub => {
    sub.pending = [...(sub.pending || []), { title, body, url: url || '/', at: now() }].slice(-10);
    pushOne(sub).then(r => { if (r === 'gone') { db.push = db.push.filter(x => x !== sub); save(); } }).catch(e => console.error('Push failed:', e.message));
  });
  save();
}
function notifyRiders(title, body) {
  db.users.filter(u => u.riderId).forEach(u => {
    const r = db.riders.find(r => r.id === u.riderId);
    if (r && r.approved !== false && !r.suspended && r.active !== false) notify('u:' + u.id, title, body, '/rider');
  });
}
function onStatus(o, status) {
  const buyer = 'u:' + o.userId, code = '#' + o.code, vu = db.users.find(u => u.vendorId === o.vendorId), ru = o.riderId && db.users.find(u => u.riderId === o.riderId);
  if (status === 'paid') {
    notify(buyer, 'Payment confirmed', `Order ${code} is paid. Waiting for the shop to accept.`, '/');
    if (vu) notify('u:' + vu.id, 'New order!', `Order ${code}: ${o.items.map(i => i.qty + 'x ' + i.name).join(', ')}. Open Orders and accept it.`, '/vendor');
  } else if (status === 'accepted') {
    notify(buyer, 'The shop accepted your order', `Order ${code} is being prepared.`, '/');
    if (o.method === 'delivery') notifyRiders('New delivery available', `Order ${code}: earn ${naira(o.deliveryFee)}. Tap to accept.`);
  } else if (status === 'ready') {
    if (o.method === 'pickup') notify(buyer, 'Ready for pickup', `Order ${code} is ready at the shop.`, '/');
    else if (ru) { notify('u:' + ru.id, 'Order ready', `Order ${code} is ready. Go and collect it.`, '/rider'); notify(buyer, 'Order is ready', `The rider is collecting order ${code}.`, '/'); }
  } else if (status === 'picked_up') notify(buyer, 'Your order is on the way', `The rider has picked up order ${code}. Track it live.`, '/');
  else if (status === 'delivered') notify(buyer, 'Delivered', `Order ${code} has been delivered. Enjoy!`, '/');
  else if (status === 'completed') notify(buyer, 'Order complete', `Order ${code} was collected. Thank you!`, '/');
  else if (status === 'cancelled') { notify(buyer, 'Order cancelled', `Order ${code} was cancelled. If you paid, you will be refunded.`, '/'); if (ru) notify('u:' + ru.id, 'Order cancelled', `Order ${code} was cancelled.`, '/rider'); }
}
route('GET', '/api/push/key', () => ({ key: vapid().pub }));
route('POST', '/api/push/subscribe', ({ req, body, ip }) => {
  if (limited(ip, 'push', 60, 600000)) fail(429, 'Too many attempts');
  const a = getAuth(req);
  if (!a || !['user', 'admin'].includes(a.type)) fail(401, 'Please log in');
  const ep = str((body.subscription || {}).endpoint, 600);
  if (!/^https:\/\//.test(ep)) fail(400, 'Invalid subscription');
  const owner = a.type === 'admin' ? 'admin' : 'u:' + a.id;
  let sub = db.push.find(s => s.endpoint === ep);
  if (sub) sub.owner = owner; else { db.push.push({ id: uid(5), owner, endpoint: ep, pending: [], at: now() }); }
  const mine = db.push.filter(s => s.owner === owner);
  if (mine.length > 6) db.push = db.push.filter(s => s.owner !== owner || mine.slice(-6).includes(s));
  save(); return { ok: true };
});
route('POST', '/api/push/unsubscribe', ({ body }) => { db.push = db.push.filter(s => s.endpoint !== body.endpoint); save(); return { ok: true }; });
route('POST', '/api/push/pending', ({ body, ip }) => {
  if (limited(ip, 'pushp', 120, 600000)) fail(429, 'Too many requests');
  const sub = db.push.find(s => s.endpoint === body.endpoint);
  if (!sub) return { messages: [] };
  const messages = sub.pending || []; sub.pending = []; save();
  return { messages };
});

// ---------- delivery quote, rider location, live tracking ----------
route('GET', '/api/quote', ({ query }) => {
  const v = db.vendors.find(v => v.id === query.vendorId);
  if (!v) fail(404, 'Shop not found');
  const q = quoteFor(v, readCoords({ lat: query.lat, lng: query.lng }));
  return { deliveryFee: q.fee, km: q.km, needLocation: !!q.needLocation, tooFar: !!q.tooFar, shop: { name: v.name, address: v.address, lat: validCoord(v.lat, v.lng) ? v.lat : null, lng: validCoord(v.lat, v.lng) ? v.lng : null } };
});
route('POST', '/api/rider/location', ({ auth, body }) => {
  const r = db.riders.find(r => r.id === auth.id);
  const c = readCoords(body);
  if (!r || !c) fail(400, 'Invalid location');
  r.lat = c.lat; r.lng = c.lng; r.locAt = now();
  return { ok: true };
}, 'rider');
route('GET', '/api/user/orders/:code/track', ({ auth, params }) => {
  const o = db.orders.find(o => o.code === params.code.toUpperCase() && o.userId === auth.id);
  if (!o) fail(404, 'Order not found');
  const v = db.vendors.find(v => v.id === o.vendorId) || {};
  const r = o.riderId && ['accepted', 'ready', 'picked_up'].includes(o.status) ? db.riders.find(r => r.id === o.riderId) : null;
  const shop = validCoord(v.lat, v.lng) ? { lat: v.lat, lng: v.lng } : null;
  const dest = o.buyer && validCoord(o.buyer.lat, o.buyer.lng) ? { lat: o.buyer.lat, lng: o.buyer.lng } : null;
  const rc = r && validCoord(r.lat, r.lng) ? { lat: r.lat, lng: r.lng } : null;
  let etaMin = null;
  const target = o.status === 'picked_up' ? dest : shop;
  if (rc && target) etaMin = Math.max(1, Math.round(haversine(rc, target) * 1.3 / 25 * 60));
  return { code: o.code, status: o.status, method: o.method, shopName: v.name, shop, dest, etaMin,
    rider: r ? { name: r.name, phone: r.phone, vehicle: r.vehicle || '', loc: rc, at: r.locAt || null } : null };
}, 'user');

// ---------- support chat ----------
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
route('GET', '/api/support', ({ auth, query }) => {
  const msgs = db.support.filter(m => m.userId === auth.id);
  const unread = msgs.filter(m => m.from === 'admin' && !m.seen).length;
  if (query.open === '1') { msgs.forEach(m => { if (m.from === 'admin') m.seen = true; }); if (unread) save(); }
  return { messages: msgs.slice(-100), unread: query.open === '1' ? 0 : unread };
}, 'user');
route('POST', '/api/support', ({ auth, body }) => {
  if (limited(auth.id, 'sup', 30, 600000)) fail(429, 'Slow down a little');
  const text = str(body.text, 500);
  if (!text) fail(400, 'Type a message');
  const u = db.users.find(u => u.id === auth.id);
  db.support.push({ id: uid(5), userId: auth.id, from: 'user', text, at: now(), seen: false });
  if (db.support.length > 5000) db.support = db.support.slice(-4000);
  save();
  notify('admin', 'Support message', `${u.name}: ${text.slice(0, 80)}`, '/admin');
  return { ok: true };
}, 'user');
route('GET', '/api/admin/support', () => {
  const by = {};
  db.support.forEach(m => { const c = (by[m.userId] ||= { userId: m.userId, last: null, unread: 0 }); c.last = m; if (m.from === 'user' && !m.seen) c.unread++; });
  return { chats: Object.values(by).map(c => { const u = db.users.find(u => u.id === c.userId) || {}; return { ...c, name: u.name, phone: u.phone, isVendor: !!u.vendorId, isRider: !!u.riderId }; }).sort((a, b) => b.last.at.localeCompare(a.last.at)) };
}, 'admin');
route('GET', '/api/admin/support/:userId', ({ params }) => {
  const msgs = db.support.filter(m => m.userId === params.userId);
  msgs.forEach(m => { if (m.from === 'user') m.seen = true; }); save();
  const u = db.users.find(u => u.id === params.userId) || {};
  return { user: { name: u.name, phone: u.phone, email: u.email }, messages: msgs.slice(-200) };
}, 'admin');
route('POST', '/api/admin/support/:userId', ({ params, body }) => {
  const u = db.users.find(u => u.id === params.userId);
  const text = str(body.text, 500);
  if (!u || !text) fail(400, 'Type a message');
  db.support.push({ id: uid(5), userId: u.id, from: 'admin', text, at: now(), seen: false });
  save();
  notify('u:' + u.id, 'Support replied', text.slice(0, 100), '/');
  return { ok: true };
}, 'admin');

// ---------- forgot password (no email needed: you give the person a one-time code) ----------
route('POST', '/api/user/forgot', ({ body, ip }) => {
  if (limited(ip, 'forgot', 8, 600000)) fail(429, 'Too many attempts, try again later');
  const id = str(body.login, 120).toLowerCase();
  const u = db.users.find(u => u.email === id || (id.replace(/\D/g, '').length >= 10 && normPhone(u.phone) === normPhone(id)));
  if (u) { u.resetRequestedAt = now(); u.resetDoneAt = null; save(); notify('admin', 'Password reset request', `${u.name} (${u.phone}) forgot their password.`, '/admin'); }
  return { ok: true };
});
route('POST', '/api/user/reset', ({ body, ip }) => {
  if (limited(ip, 'reset', 10, 600000)) fail(429, 'Too many attempts, try again later');
  const id = str(body.login, 120).toLowerCase(), password = String(body.password || '');
  const u = db.users.find(u => u.email === id || (id.replace(/\D/g, '').length >= 10 && normPhone(u.phone) === normPhone(id)));
  if (password.length < 6) fail(400, 'Password must be at least 6 characters');
  const bad = () => fail(400, 'That code is wrong or has expired. Ask support for a new one.');
  if (!u || !u.resetHash || Date.now() > u.resetExp) bad();
  if ((u.resetTries = (u.resetTries || 0) + 1) > 5) { u.resetHash = null; save(); bad(); }
  if (sha(String(body.code || '').trim()) !== u.resetHash) { save(); bad(); }
  u.passHash = hashPw(password); u.resetHash = null; u.resetTries = 0; u.resetDoneAt = now();
  Object.keys(db.sessions).forEach(t => { if (db.sessions[t].type === 'user' && db.sessions[t].id === u.id) delete db.sessions[t]; });
  save();
  return { ok: true };
});
route('GET', '/api/admin/users', () => ({ users: db.users.map(u => ({ id: u.id, name: u.name, email: u.email, phone: u.phone, isVendor: !!u.vendorId, isRider: !!u.riderId, createdAt: u.createdAt, resetRequestedAt: u.resetDoneAt ? null : u.resetRequestedAt || null })).sort((a, b) => (b.resetRequestedAt || '').localeCompare(a.resetRequestedAt || '') || b.createdAt.localeCompare(a.createdAt)).slice(0, 500) }), 'admin');
route('POST', '/api/admin/users/:id/reset', ({ params }) => {
  const u = db.users.find(u => u.id === params.id);
  if (!u) fail(404, 'User not found');
  const code = String(crypto.randomInt(100000, 1000000));
  u.resetHash = sha(code); u.resetExp = Date.now() + 24 * 3600e3; u.resetTries = 0;
  save();
  return { code, name: u.name, phone: u.phone };
}, 'admin');

// ---------- server ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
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
        if (auth && auth.type === 'vendor' && req.method !== 'GET') { const sv = db.vendors.find(v => v.id === auth.id); if (sv && sv.suspended) fail(403, 'Your shop is suspended, so you cannot make changes. Contact support.'); }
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
  db.ratings = db.ratings || [];
  db.settings = db.settings || {};
  db.users = db.users || [];
  db.support = db.support || [];
  db.push = db.push || [];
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
