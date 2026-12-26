'use strict';
/**
 * قادرون باختلاف — منصة مراكز التأهيل، خادم متعدد المراكز (multi-tenant)
 * Node.js + SQLite (node:sqlite) — بدون أي حزم خارجية.
 *
 * التشغيل:  node server.js            (PORT=8080 افتراضيًا)
 * أول تشغيل: ينشئ قاعدة البيانات + خطط وأسعار افتراضية + مدير منصة
 *            (ADMIN_EMAIL / ADMIN_PASSWORD من البيئة، أو كلمة سر تُطبع مرة واحدة).
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 8080);
const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const DB_FILE = process.env.DB_FILE || path.join(DATA_DIR, 'platform.db');
const PUBLIC = path.join(ROOT, 'public');
const LIBRARY_FILE = path.join(PUBLIC, 'library.json');
const SESSION_DAYS = 30;
const MAX_BODY = 12 * 1024 * 1024;

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

/* ------------------------------------------------------------------ schema */
db.exec(`
CREATE TABLE IF NOT EXISTS centers(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT UNIQUE, address TEXT DEFAULT '',
  phones TEXT DEFAULT '', status TEXT DEFAULT 'active', rev INTEGER DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users(
  id TEXT PRIMARY KEY, center_id TEXT NOT NULL, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL,
  phone TEXT DEFAULT '', role TEXT NOT NULL DEFAULT 'owner', pass_hash TEXT NOT NULL,
  pass_salt TEXT NOT NULL, active INTEGER DEFAULT 1, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions(
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS plans(
  id TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL, tagline TEXT DEFAULT '',
  price REAL, currency TEXT DEFAULT 'EGP', features TEXT DEFAULT '[]', active INTEGER DEFAULT 1,
  sort INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS addons(
  id TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL, description TEXT DEFAULT '',
  price REAL, currency TEXT DEFAULT 'EGP', features TEXT DEFAULT '[]', active INTEGER DEFAULT 1
);
CREATE TABLE IF NOT EXISTS subscriptions(
  id TEXT PRIMARY KEY, center_id TEXT NOT NULL, plan_id TEXT NOT NULL, status TEXT DEFAULT 'active',
  started_at TEXT NOT NULL, current_period_end TEXT, note TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS center_addons(
  id TEXT PRIMARY KEY, center_id TEXT NOT NULL, addon_id TEXT NOT NULL, status TEXT DEFAULT 'active',
  purchased_at TEXT NOT NULL, expires_at TEXT
);
CREATE TABLE IF NOT EXISTS orders(
  id TEXT PRIMARY KEY, center_id TEXT NOT NULL, kind TEXT NOT NULL, ref_id TEXT, label TEXT DEFAULT '',
  amount REAL, currency TEXT DEFAULT 'EGP', status TEXT DEFAULT 'pending', note TEXT DEFAULT '',
  created_at TEXT NOT NULL, paid_at TEXT
);
CREATE TABLE IF NOT EXISTS tenant_data(
  center_id TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL,
  updated_at TEXT, PRIMARY KEY(center_id, kind, id)
);
CREATE TABLE IF NOT EXISTS tenant_deleted(
  center_id TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, deleted_at TEXT,
  PRIMARY KEY(center_id, kind, id)
);
CREATE TABLE IF NOT EXISTS booking_requests(
  id TEXT PRIMARY KEY, center_id TEXT NOT NULL, child_name TEXT NOT NULL, phone TEXT NOT NULL,
  governorate TEXT DEFAULT '', city TEXT DEFAULT '', address TEXT DEFAULT '', note TEXT DEFAULT '',
  date TEXT NOT NULL, time TEXT NOT NULL, status TEXT DEFAULT 'pending',
  created_at TEXT NOT NULL, decided_at TEXT, decided_by TEXT, appointment_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_bookings_center ON booking_requests(center_id, status, date);
CREATE TABLE IF NOT EXISTS platform_admins(
  id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  pass_hash TEXT NOT NULL, pass_salt TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_sessions(
  id TEXT PRIMARY KEY, admin_id TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS platform_settings(key TEXT PRIMARY KEY, value TEXT);
CREATE INDEX IF NOT EXISTS idx_data_center ON tenant_data(center_id, kind);
CREATE INDEX IF NOT EXISTS idx_sessions_exp ON sessions(expires_at);
`);

/* ------------------------------------------------------------------ helpers */
const nowISO = () => new Date().toISOString();
const uid = (p = '') => p + crypto.randomUUID();
const json = (v) => JSON.stringify(v === undefined ? null : v);
const parseJSON = (s, fb) => { try { return JSON.parse(s); } catch (e) { return fb; } };

function hashPassword(password, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return { salt, hash };
}
function checkPassword(password, salt, hash) {
  const h = crypto.scryptSync(String(password), salt, 64);
  const b = Buffer.from(hash, 'hex');
  return h.length === b.length && crypto.timingSafeEqual(h, b);
}

function getSetting(key, fallback) {
  const row = db.prepare('SELECT value FROM platform_settings WHERE key = ?').get(key);
  return row ? parseJSON(row.value, row.value) : fallback;
}
function setSetting(key, value) {
  db.prepare('INSERT INTO platform_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, json(value));
}

/* ------------------------------------------------------------------ seed */
const FEATURES = [
  { k: 'patients', t: 'ملفات المرضى' },
  { k: 'booking', t: 'المواعيد والحجز' },
  { k: 'assessments', t: 'التقييم والمقاييس' },
  { k: 'sessions', t: 'الجلسات والحضور' },
  { k: 'accounts', t: 'الحسابات والمدفوعات' },
  { k: 'staff', t: 'الموظفين والأخصائيين' },
  { k: 'reports', t: 'التقارير' },
  { k: 'exports', t: 'التصدير والنسخ الاحتياطي' },
  { k: 'messaging', t: 'الرسائل والتذكير' },
  { k: 'invoices', t: 'الفواتير والطباعة' }
];

function seedScales() {
  const opt3 = [{ l: 'طبيعي', s: 1 }, { l: 'متوسط', s: 3 }, { l: 'عالي', s: 5 }];
  const carsOpts = [
    { l: '1 طبيعي', s: 1 }, { l: '1.5 بسيط', s: 1.5 }, { l: '2 خفيف', s: 2 }, { l: '2.5 متوسط', s: 2.5 },
    { l: '3 شديد', s: 3 }, { l: '3.5 شديد جدًا', s: 3.5 }, { l: '4 شديد للغاية', s: 4 }
  ];
  const neuro = ['مواءمة العين (العضلات)', 'انحراف البصر الشبكي', 'السمع', 'توازن الجسم/الرقبة', 'التآزر الحركي (الرأس/الرقبة)',
    'التوازن مع الحركة', 'توازن الجسم/الذراعين', 'التآزر الحركي (الذراعان)', 'الحركة الدقيقة للذراعين واليدين',
    'الحركة الدقيقة للأصابع', 'التآزر بين اليد والعين', 'الحس العميق/الوضعي', 'الإحساس باللمس',
    'التمييز بين اليمين واليسار', 'النطق السليم'];
  const cars = ['العلاقات الشخصية', 'التقليد', 'الاستجابة الانفعالية', 'استخدام الجسم', 'استخدام الأشياء',
    'التكيّف مع التغيير', 'الاستجابة البصرية', 'الاستجابة السمعية', 'الذوق والشم واللمس', 'الخوف أو العصبية',
    'التواصل اللفظي', 'التواصل غير اللفظي', 'مستوى النشاط', 'مستوى الوظيفة الفكرية', 'الانطباع العام'];
  return [
    {
      id: 'scale-neuro-screen', name: 'مقياس الفرز العصبي السريع', nameEn: 'Neurological Screening Scale',
      desc: 'مقياس فرز سريع من ١٥ بندًا يغطي العين والسمع والتوازن والتآزر الحركي والحس والنطق.',
      items: neuro.map(t => ({ t, opts: opt3 })),
      ranges: [
        { min: 15, max: 25, label: 'طبيعي', tone: 'ok', note: 'المستوى داخل المدى الطبيعي.' },
        { min: 26, max: 45, label: 'متوسط', tone: 'warn', note: 'يوجد تأثر في بعض البنود — يُفضل إعادة الفحص.' },
        { min: 46, max: 75, label: 'عالي', tone: 'bad', note: 'تأثر واضح في عدة بنود — يحتاج تقييمًا أعمق.' }
      ],
      builtin: true, createdAt: nowISO(), updatedAt: nowISO()
    },
    {
      id: 'scale-cars', name: 'مقياس تقييم التوحد في الطفولة', nameEn: 'C.A.R.S',
      desc: '١٥ بندًا، كل بند من ١ إلى ٤ بخطوات نصف درجة. المجموع من ١٥ إلى ٦٠.',
      items: cars.map(t => ({ t, opts: carsOpts })),
      ranges: [
        { min: 15, max: 29.5, label: 'غير مصاب بالتوحد', tone: 'ok', note: 'الدرجة أقل من ٣٠.' },
        { min: 30, max: 36.5, label: 'توحد خفيف إلى متوسط', tone: 'warn', note: 'من ٣٠ إلى ٣٦٫٥ — متابعة وبرنامج تدخل مبكر.' },
        { min: 37, max: 60, label: 'توحد شديد', tone: 'bad', note: '٣٧ أو أكثر — تدخل مكثف.' }
      ],
      builtin: true, createdAt: nowISO(), updatedAt: nowISO()
    }
  ];
}

function seedPlatform() {
  const count = db.prepare('SELECT COUNT(*) AS n FROM plans').get().n;
  if (!count) {
    const ins = db.prepare('INSERT INTO plans(id,code,name,tagline,price,currency,features,active,sort) VALUES(?,?,?,?,?,?,?,?,?)');
    ins.run('plan-free', 'free', 'المجانية', 'ملفات المرضى والحجز والتقييم — مجانًا دايمًا', 0, 'EGP',
      json(['patients', 'booking', 'assessments']), 1, 1);
    ins.run('plan-pro', 'pro', 'الاشتراك الشهري', 'المنصة كاملة: الجلسات والحسابات والموظفين والتقارير', null, 'EGP',
      json(['patients', 'booking', 'assessments', 'sessions', 'accounts', 'staff', 'reports', 'exports']), 1, 2);
  }
  const addonCount = db.prepare('SELECT COUNT(*) AS n FROM addons').get().n;
  if (!addonCount) {
    const ins = db.prepare('INSERT INTO addons(id,code,name,description,price,currency,features,active) VALUES(?,?,?,?,?,?,?,?)');
    ins.run('addon-scales', 'scales_pro', 'وحدة المقاييس المتقدمة', 'مكتبة مقاييس إضافية وتقارير تقييم مفصلة.', null, 'EGP', json(['assessments']), 1);
    ins.run('addon-msg', 'messaging', 'وحدة الرسائل والتذكير', 'تذكير المرضى بالمواعيد والمدفوعات.', null, 'EGP', json(['messaging']), 1);
    ins.run('addon-inv', 'invoices', 'وحدة الفواتير والطباعة', 'فواتير وإيصالات مطبوعة للمرضى.', null, 'EGP', json(['invoices']), 1);
  }
  if (getSetting('currency', null) === null) setSetting('currency', 'EGP');
  if (getSetting('trial_days', null) === null) setSetting('trial_days', 0);
  if (getSetting('payment_provider', null) === null) setSetting('payment_provider', '');
  if (getSetting('platform_name', null) === null) setSetting('platform_name', 'قادرون باختلاف');

  const admins = db.prepare('SELECT COUNT(*) AS n FROM platform_admins').get().n;
  if (!admins) {
    const email = process.env.ADMIN_EMAIL || 'admin@platform.local';
    let pass = process.env.ADMIN_PASSWORD;
    let generated = false;
    if (!pass) { pass = crypto.randomBytes(9).toString('base64url'); generated = true; }
    const { salt, hash } = hashPassword(pass);
    db.prepare('INSERT INTO platform_admins(id,email,name,pass_hash,pass_salt,created_at) VALUES(?,?,?,?,?,?)')
      .run(uid('adm-'), email.toLowerCase(), 'مدير المنصة', hash, salt, nowISO());
    if (generated) {
      console.log('\n=== مدير المنصة (أول تشغيل) ===');
      console.log('الإيميل: ' + email);
      console.log('كلمة السر: ' + pass);
      console.log('(تُطبع مرة واحدة — غيّرها من متغيرات البيئة أو من شاشة المدير)\n');
    }
  }
}
seedPlatform();

/* ------------------------------------------------------------------ plans / features */
function planById(id) { return db.prepare('SELECT * FROM plans WHERE id = ?').get(id); }
function activeSubscription(centerId) {
  return db.prepare(`SELECT s.*, p.code AS plan_code, p.name AS plan_name, p.features AS plan_features, p.price AS plan_price
                     FROM subscriptions s JOIN plans p ON p.id = s.plan_id
                     WHERE s.center_id = ? AND s.status = 'active' ORDER BY s.started_at DESC LIMIT 1`).get(centerId);
}
function centerAddons(centerId) {
  return db.prepare(`SELECT ca.*, a.code, a.name, a.features, a.price, a.description
                     FROM center_addons ca JOIN addons a ON a.id = ca.addon_id
                     WHERE ca.center_id = ? AND ca.status = 'active'`).all(centerId);
}
function centerFeatures(center) {
  if (!center || center.status !== 'active') return [];
  const sub = activeSubscription(center.id);
  const feats = new Set(sub ? parseJSON(sub.plan_features, []) : ['patients', 'booking', 'assessments']);
  centerAddons(center.id).forEach(a => parseJSON(a.features, []).forEach(f => feats.add(f)));
  return [...feats];
}

/* ------------------------------------------------------------------ http utils */
function send(res, code, obj, headers) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  }, headers || {}));
  res.end(body);
}
function fail(res, code, message) { send(res, code, { error: message }); }

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('too_large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new Error('bad_json')); }
    });
    req.on('error', reject);
  });
}
function cookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach(part => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}
function setCookie(res, name, value, maxAgeSec) {
  const c = `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}`;
  res.setHeader('Set-Cookie', c);
}

/* ------------------------------------------------------------------ sessions */
function createSession(table, col, ownerId) {
  const token = crypto.randomBytes(32).toString('hex');
  const exp = new Date(Date.now() + SESSION_DAYS * 864e5).toISOString();
  db.prepare(`INSERT INTO ${table}(id,${col},expires_at,created_at) VALUES(?,?,?,?)`).run(token, ownerId, exp, nowISO());
  return { token, exp };
}
function currentUser(req) {
  const t = cookies(req).sid;
  if (!t) return null;
  const s = db.prepare('SELECT * FROM sessions WHERE id = ?').get(t);
  if (!s) return null;
  if (new Date(s.expires_at) < new Date()) { db.prepare('DELETE FROM sessions WHERE id = ?').run(t); return null; }
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(s.user_id);
  if (!u || !u.active) return null;
  const center = db.prepare('SELECT * FROM centers WHERE id = ?').get(u.center_id);
  return { user: u, center };
}
function currentAdmin(req) {
  const t = cookies(req).asid;
  if (!t) return null;
  const s = db.prepare('SELECT * FROM admin_sessions WHERE id = ?').get(t);
  if (!s) return null;
  if (new Date(s.expires_at) < new Date()) { db.prepare('DELETE FROM admin_sessions WHERE id = ?').run(t); return null; }
  return db.prepare('SELECT * FROM platform_admins WHERE id = ?').get(s.admin_id) || null;
}

/* ------------------------------------------------------------------ tenant data */
const KINDS = ['patients', 'staff', 'appointments', 'sessions', 'payments', 'expenses', 'scales', 'evaluations', 'caseStudies', 'portage', 'ablls', 'sensoryPlans'];
const KIND_FEATURE = {
  patients: 'patients', appointments: 'booking', scales: 'assessments', evaluations: 'assessments',
  sessions: 'sessions', payments: 'accounts', expenses: 'accounts', staff: 'staff', caseStudies: 'assessments', portage: 'assessments', ablls: 'assessments', sensoryPlans: 'assessments'
};

function loadTenantData(centerId) {
  const rows = db.prepare('SELECT kind,id,payload FROM tenant_data WHERE center_id = ?').all(centerId);
  const out = {};
  KINDS.forEach(k => { out[k] = []; });
  rows.forEach(r => {
    if (!out[r.kind]) out[r.kind] = [];
    out[r.kind].push(parseJSON(r.payload, null));
  });
  KINDS.forEach(k => { out[k] = out[k].filter(Boolean); });
  return out;
}
function saveTenantData(centerId, data, deleted) {
  const up = db.prepare(`INSERT INTO tenant_data(center_id,kind,id,payload,updated_at) VALUES(?,?,?,?,?)
                         ON CONFLICT(center_id,kind,id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at`);
  let written = 0;
  for (const kind of KINDS) {
    const list = Array.isArray(data[kind]) ? data[kind] : [];
    for (const row of list) {
      if (!row || !row.id) continue;
      up.run(centerId, kind, String(row.id), JSON.stringify(row), row.updatedAt || nowISO());
      written++;
    }
  }
  if (deleted && typeof deleted === 'object') {
    const del = db.prepare('DELETE FROM tenant_data WHERE center_id = ? AND kind = ? AND id = ?');
    const tomb = db.prepare('INSERT OR REPLACE INTO tenant_deleted(center_id,kind,id,deleted_at) VALUES(?,?,?,?)');
    for (const kind of Object.keys(deleted)) {
      if (!KINDS.includes(kind) || !Array.isArray(deleted[kind])) continue;
      for (const id of deleted[kind]) { del.run(centerId, kind, String(id)); tomb.run(centerId, kind, String(id), nowISO()); }
    }
  }
  return written;
}

function defaultSettings(center) {
  return {
    name: center.name,
    fullName: center.name,
    address: center.address || '',
    phones: center.phones || '',
    currency: 'ج.م',
    defaultFee: 0,
    workStart: '10:00',
    workEnd: '20:00'
  };
}

/* ------------------------------------------------------------------ public booking (ولي الأمر) */
const BOOK_STEP = 30;          /* دقائق بين كل ميعاد */
const BOOK_DAYS = 60;          /* أقصى مدة للحجز المستقبلي */
const BOOK_LEAD_MIN = 60;      /* أقل مهلة قبل الميعاد في نفس اليوم */

function hhmmMin(t) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || '').trim());
  if (!m) return null;
  const v = Number(m[1]) * 60 + Number(m[2]);
  return v >= 0 && v < 1440 ? v : null;
}
function minHHMM(x) { return String(Math.floor(x / 60)).padStart(2, '0') + ':' + String(x % 60).padStart(2, '0'); }

/* "الآن" بتوقيت القاهرة — السيرفر شغال UTC */
function cairoNow() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date());
  const o = {};
  parts.forEach(x => { if (x.type !== 'literal') o[x.type] = x.value; });
  return { date: o.year + '-' + o.month + '-' + o.day, min: Number(o.hour) * 60 + Number(o.minute) };
}
function addDaysISO(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
}
function centerSettingsPayload(centerId) {
  const row = db.prepare("SELECT payload FROM tenant_data WHERE center_id = ? AND kind = 'settings' AND id = 'settings'").get(centerId);
  return row ? parseJSON(row.payload, {}) : {};
}
function centerBookedTimes(centerId, date, excludeReqId) {
  const taken = new Set();
  const rows = db.prepare("SELECT payload FROM tenant_data WHERE center_id = ? AND kind = 'appointments'").all(centerId);
  rows.forEach(r => {
    const a = parseJSON(r.payload, null);
    if (!a || a.date !== date || a.status === 'canceled') return;
    const t = hhmmMin(a.time);
    if (t != null) taken.add(t);
  });
  const reqs = db.prepare("SELECT id,time FROM booking_requests WHERE center_id = ? AND date = ? AND status IN ('pending','confirmed')").all(centerId, date);
  reqs.forEach(r => { if (excludeReqId && r.id === excludeReqId) return; const t = hhmmMin(r.time); if (t != null) taken.add(t); });
  return taken;
}
function centerSlots(centerId, date, excludeReqId) {
  const s = centerSettingsPayload(centerId);
  let start = hhmmMin(s.workStart) , end = hhmmMin(s.workEnd);
  if (start == null) start = 600;
  if (end == null || end <= start) end = 1200;
  const taken = centerBookedTimes(centerId, date, excludeReqId);
  const now = cairoNow();
  const out = [];
  for (let t = start; t + BOOK_STEP <= end; t += BOOK_STEP) {
    let ok = !taken.has(t);
    if (ok && date === now.date && t < now.min + BOOK_LEAD_MIN) ok = false;
    out.push({ time: minHHMM(t), ok: ok });
  }
  return out;
}
function publicBookingLink(center) {
  const key = (center && (center.slug || center.id)) || '';
  return '/#/parent?c=' + encodeURIComponent(key);
}
/* المركز يتعرف بالـid أو بالـslug (اللينك يفضل شغال لو الـid اتغيّر) */
function centerByPublicKey(key) {
  return db.prepare('SELECT * FROM centers WHERE id = ? OR slug = ?').get(String(key || ''), String(key || '')) || null;
}

/* حد بسيط ضد السبام: ٨ طلبات كل ١٠ دقايق من نفس الـIP */
const bookRate = new Map();
function bookRateOk(ip) {
  const now = Date.now();
  const hit = bookRate.get(ip) || { n: 0, until: now + 600000 };
  if (now > hit.until) { hit.n = 0; hit.until = now + 600000; }
  hit.n++;
  bookRate.set(ip, hit);
  if (bookRate.size > 5000) bookRate.clear();
  return hit.n <= 8;
}

/* ------------------------------------------------------------------ مكتبة الأنشطة */
let LIBRARY = { total: 0, counts: {}, domains: {}, note: '', source: '', items: [], byId: new Map() };
function libNorm(x) {
  return String(x == null ? '' : x)
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي').replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ').trim().toLowerCase();
}
function loadLibrary() {
  try {
    const d = JSON.parse(fs.readFileSync(LIBRARY_FILE, 'utf8'));
    const items = (d.items || []).map(x => ({ id: x.id, t: x.t, ty: x.ty || 'أخرى', tyl: x.tyl || 'نصوص أخرى', dm: x.dm || '', hay: libNorm(x.t) }));
    LIBRARY = {
      total: d.total || items.length, counts: d.counts || {}, domains: d.domains || {},
      note: d.note || '', source: d.source || '', items: items,
      byId: new Map(items.map(x => [x.id, x]))
    };
    console.log('مكتبة الأنشطة: ' + items.length + ' نص');
  } catch (e) {
    console.log('مكتبة الأنشطة غير متاحة: ' + e.message);
  }
}

/* ------------------------------------------------------------------ routing */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const p = url.pathname;

  try {
    if (p.startsWith('/api/')) return await api(req, res, url);

    /* static */
    let file = p === '/' ? '/index.html' : p;
    const full = path.join(PUBLIC, path.normalize(file).replace(/^(\.\.[/\\])+/, ''));
    if (!full.startsWith(PUBLIC) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      const index = path.join(PUBLIC, 'index.html');
      if (fs.existsSync(index)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(fs.readFileSync(index));
      }
      return fail(res, 404, 'not_found');
    }
    const ext = path.extname(full).toLowerCase();
    const types = {
      '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
      '.webmanifest': 'application/manifest+json; charset=utf-8',
      '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon'
    };
    res.writeHead(200, {
      'Content-Type': types[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=3600'
    });
    return res.end(fs.readFileSync(full));
  } catch (err) {
    console.error(err);
    return fail(res, 500, 'server_error');
  }
});

/* ------------------------------------------------------------------ api */
async function api(req, res, url) {
  const p = url.pathname;
  const method = req.method;

  /* ---------- public ---------- */
  if (p === '/api/health') return send(res, 200, { ok: true, version: '2.0.0' });

  if (p === '/api/public/plans' && method === 'GET') {
    const plans = db.prepare('SELECT * FROM plans WHERE active = 1 ORDER BY sort').all()
      .map(x => ({ id: x.id, code: x.code, name: x.name, tagline: x.tagline, price: x.price, currency: x.currency, features: parseJSON(x.features, []) }));
    const addons = db.prepare('SELECT * FROM addons WHERE active = 1').all()
      .map(x => ({ id: x.id, code: x.code, name: x.name, description: x.description, price: x.price, currency: x.currency }));
    return send(res, 200, {
      plans, addons, features: FEATURES, currency: getSetting('currency', 'EGP'),
      platform_name: getSetting('platform_name', 'قادرون باختلاف')
    });
  }

  /* ---------- public booking: centers / slots / request ---------- */
  if (p === '/api/public/centers' && method === 'GET') {
    const rows = db.prepare("SELECT id,name,slug,address,phones FROM centers WHERE status = 'active' ORDER BY name").all();
    return send(res, 200, { centers: rows.map(c => ({ id: c.id, slug: c.slug || '', name: c.name, address: c.address || '', phones: c.phones || '' })) });
  }

  let pm = /^\/api\/public\/centers\/([\w-]+)\/slots$/.exec(p);
  if (pm && method === 'GET') {
    const center = centerByPublicKey(pm[1]);
    if (!center || center.status !== 'active') return fail(res, 404, 'المركز غير متاح');
    const now = cairoNow();
    const date = url.searchParams.get('date') || now.date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return fail(res, 400, 'التاريخ غير صحيح');
    if (date < now.date || date > addDaysISO(now.date, BOOK_DAYS)) return fail(res, 400, 'التاريخ خارج نطاق الحجز');
    const s = centerSettingsPayload(center.id);
    return send(res, 200, {
      center: { id: center.id, name: center.name, address: center.address || '', phones: center.phones || '' },
      date: date, today: now.date, step: BOOK_STEP,
      workStart: s.workStart || '10:00', workEnd: s.workEnd || '20:00',
      slots: centerSlots(center.id, date)
    });
  }

  pm = /^\/api\/public\/centers\/([\w-]+)\/bookings$/.exec(p);
  if (pm && method === 'POST') {
    const center = centerByPublicKey(pm[1]);
    if (!center || center.status !== 'active') return fail(res, 404, 'المركز غير متاح');
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'x';
    if (!bookRateOk(ip)) return fail(res, 429, 'حاول تاني بعد شوية');
    const b = await readBody(req);
    const childName = String(b.child_name || '').trim().replace(/\s+/g, ' ');
    const phone = String(b.phone || '').replace(/[^\d+]/g, '');
    const gov = String(b.governorate || '').trim().slice(0, 40);
    const city = String(b.city || '').trim().slice(0, 60);
    const addr = String(b.address || '').trim().slice(0, 160);
    const note = String(b.note || '').trim().slice(0, 400);
    const date = String(b.date || '').trim();
    const time = String(b.time || '').trim();
    if (childName.length < 2 || childName.length > 60) return fail(res, 400, 'اكتب اسم الطفل');
    if (phone.replace(/\D/g, '').length < 8 || phone.replace(/\D/g, '').length > 15) return fail(res, 400, 'رقم الموبايل غير صحيح');
    if (!gov) return fail(res, 400, 'اختار المحافظة');
    if (!city) return fail(res, 400, 'اكتب المدينة أو المنطقة');
    const now = cairoNow();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < now.date || date > addDaysISO(now.date, BOOK_DAYS)) return fail(res, 400, 'اختار تاريخ صحيح');
    const slot = centerSlots(center.id, date).find(x => x.time === time);
    if (!slot) return fail(res, 400, 'الميعاد ده مش متاح');
    if (!slot.ok) return fail(res, 409, 'الميعاد ده اتحجز — اختار ميعاد تاني');
    const dup = db.prepare("SELECT 1 FROM booking_requests WHERE center_id = ? AND phone = ? AND date = ? AND time = ? AND status IN ('pending','confirmed')").get(center.id, phone, date, time);
    if (dup) return fail(res, 409, 'فيه طلب بنفس الرقم والميعاد بالفعل');
    const openCount = db.prepare("SELECT count(*) AS n FROM booking_requests WHERE center_id = ? AND phone = ? AND status = 'pending'").get(center.id, phone).n;
    if (openCount >= 3) return fail(res, 429, 'عندك ٣ طلبات مفتوحة — استنى رد المركز');
    const id = uid('bk-');
    db.prepare(`INSERT INTO booking_requests(id,center_id,child_name,phone,governorate,city,address,note,date,time,status,created_at)
                VALUES(?,?,?,?,?,?,?,?,?,?, 'pending', ?)`)
      .run(id, center.id, childName, phone, gov, city, addr, note, date, time, nowISO());
    return send(res, 200, {
      ok: true,
      booking: {
        id: id, ref: id.slice(3, 11).toUpperCase(), status: 'pending', date: date, time: time,
        child_name: childName, center: { id: center.id, name: center.name, address: center.address || '', phones: center.phones || '' }
      }
    });
  }

  pm = /^\/api\/public\/bookings\/([\w-]+)$/.exec(p);
  if (pm && method === 'GET') {
    const r = db.prepare('SELECT * FROM booking_requests WHERE id = ?').get(pm[1]);
    if (!r) return fail(res, 404, 'الطلب غير موجود');
    const c = db.prepare('SELECT id,name,address,phones FROM centers WHERE id = ?').get(r.center_id);
    return send(res, 200, {
      booking: {
        id: r.id, status: r.status, date: r.date, time: r.time, child_name: r.child_name,
        center: c ? { id: c.id, name: c.name, address: c.address || '', phones: c.phones || '' } : null
      }
    });
  }

  if (p === '/api/auth/register' && method === 'POST') {
    const b = await readBody(req);
    const name = String(b.center_name || '').trim();
    const person = String(b.name || '').trim();
    const email = String(b.email || '').trim().toLowerCase();
    const password = String(b.password || '');
    if (name.length < 2) return fail(res, 400, 'اسم المركز مطلوب');
    if (person.length < 2) return fail(res, 400, 'اسم المسؤول مطلوب');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(res, 400, 'الإيميل غير صحيح');
    if (password.length < 6) return fail(res, 400, 'كلمة السر ٦ حروف على الأقل');
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) return fail(res, 409, 'الإيميل مستخدم بالفعل');

    const { centerId, userId } = provisionCenter({
      name, person, email, password,
      phones: String(b.phones || ''), address: String(b.address || '')
    });
    const { token } = createSession('sessions', 'user_id', userId);
    setCookie(res, 'sid', token, SESSION_DAYS * 86400);
    return send(res, 201, { ok: true, center_id: centerId });
  }

  if (p === '/api/auth/login' && method === 'POST') {
    const b = await readBody(req);
    const email = String(b.email || '').trim().toLowerCase();
    const u = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!u || !u.active || !checkPassword(String(b.password || ''), u.pass_salt, u.pass_hash))
      return fail(res, 401, 'الإيميل أو كلمة السر غير صحيحة');
    const center = db.prepare('SELECT * FROM centers WHERE id = ?').get(u.center_id);
    if (!center) return fail(res, 403, 'المركز غير موجود');
    const { token } = createSession('sessions', 'user_id', u.id);
    setCookie(res, 'sid', token, SESSION_DAYS * 86400);
    return send(res, 200, { ok: true });
  }

  if (p === '/api/auth/logout' && method === 'POST') {
    const t = cookies(req).sid;
    if (t) db.prepare('DELETE FROM sessions WHERE id = ?').run(t);
    setCookie(res, 'sid', '', 0);
    return send(res, 200, { ok: true });
  }

  if (p === '/api/auth/me' && method === 'GET') {
    const ctx = currentUser(req);
    if (!ctx) return send(res, 200, { user: null });
    return send(res, 200, { user: publicUser(ctx.user), center: publicCenter(ctx.center), features: centerFeatures(ctx.center) });
  }

  /* ---------- admin auth ---------- */
  if (p === '/api/admin/login' && method === 'POST') {
    const b = await readBody(req);
    const email = String(b.email || '').trim().toLowerCase();
    const a = db.prepare('SELECT * FROM platform_admins WHERE email = ?').get(email);
    if (!a || !checkPassword(String(b.password || ''), a.pass_salt, a.pass_hash)) return fail(res, 401, 'بيانات غير صحيحة');
    const { token } = createSession('admin_sessions', 'admin_id', a.id);
    setCookie(res, 'asid', token, SESSION_DAYS * 86400);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/admin/logout' && method === 'POST') {
    const t = cookies(req).asid;
    if (t) db.prepare('DELETE FROM admin_sessions WHERE id = ?').run(t);
    setCookie(res, 'asid', '', 0);
    return send(res, 200, { ok: true });
  }

  /* ---------- admin api ---------- */
  if (p.startsWith('/api/admin/')) {
    const admin = currentAdmin(req);
    if (!admin) return fail(res, 401, 'محتاج دخول المدير');
    return adminApi(req, res, url, admin);
  }

  /* ---------- center api ---------- */
  const ctx = currentUser(req);
  if (!ctx) return fail(res, 401, 'محتاج تسجيل الدخول');
  const { user, center } = ctx;

  if (p === '/api/bootstrap' && method === 'GET') {
    const features = centerFeatures(center);
    const sub = activeSubscription(center.id);
    const all = loadTenantData(center.id);
    const data = { settings: null };
    const settingsRow = db.prepare("SELECT payload FROM tenant_data WHERE center_id = ? AND kind = 'settings' AND id = 'settings'").get(center.id);
    data.settings = settingsRow ? parseJSON(settingsRow.payload, defaultSettings(center)) : defaultSettings(center);
    KINDS.forEach(kind => {
      const feat = KIND_FEATURE[kind];
      data[kind] = (!feat || features.includes(feat)) ? all[kind] : [];
    });
    const locked = center.status !== 'active';
    return send(res, 200, {
      user: publicUser(user), center: publicCenter(center), features, locked,
      plan: sub ? { id: sub.plan_id, code: sub.plan_code, name: sub.plan_name, price: sub.plan_price, status: sub.status, ends: sub.current_period_end } : null,
      addons: centerAddons(center.id).map(a => ({ id: a.addon_id, name: a.name, code: a.code })),
      data, rev: center.rev, currency: getSetting('currency', 'EGP'), trial_days: getSetting('trial_days', 0),
      bookings_pending: db.prepare("SELECT count(*) AS n FROM booking_requests WHERE center_id = ? AND status = 'pending'").get(center.id).n
    });
  }

  /* ---------- center: طلبات الحجز من أولياء الأمور ---------- */
  if (p === '/api/bookings' && method === 'GET') {
    if (!centerFeatures(center).includes('booking')) return fail(res, 403, 'الحجز ضمن الاشتراك');
    const rows = db.prepare('SELECT * FROM booking_requests WHERE center_id = ? ORDER BY created_at DESC LIMIT 300').all(center.id);
    return send(res, 200, {
      requests: rows.map(r => ({
        id: r.id, ref: r.id.slice(3, 11).toUpperCase(), child_name: r.child_name, phone: r.phone,
        governorate: r.governorate || '', city: r.city || '', address: r.address || '', note: r.note || '',
        date: r.date, time: r.time, status: r.status, created_at: r.created_at,
        decided_at: r.decided_at || null, appointment_id: r.appointment_id || null
      })),
      link: publicBookingLink(center),
      center: { id: center.id, name: center.name }
    });
  }

  if (p === '/api/bookings/decide' && method === 'POST') {
    if (['owner', 'manager', 'reception'].indexOf(user.role) < 0) return fail(res, 403, 'مش صلاحيتك تأكيد طلبات الحجز');
    if (!centerFeatures(center).includes('booking')) return fail(res, 403, 'الحجز ضمن الاشتراك');
    if (center.status !== 'active') return fail(res, 403, 'المركز موقوف');
    const b = await readBody(req);
    const action = String(b.action || '');
    if (['confirm', 'reject'].indexOf(action) < 0) return fail(res, 400, 'إجراء غير معروف');
    const r = db.prepare('SELECT * FROM booking_requests WHERE id = ? AND center_id = ?').get(String(b.id || ''), center.id);
    if (!r) return fail(res, 404, 'الطلب غير موجود');
    if (r.status !== 'pending') return fail(res, 409, 'الطلب ده اتحسم قبل كده');
    if (action === 'reject') {
      db.prepare("UPDATE booking_requests SET status='rejected', decided_at=?, decided_by=? WHERE id=?").run(nowISO(), user.id, r.id);
      db.prepare('UPDATE centers SET rev = rev + 1 WHERE id = ?').run(center.id);
      return send(res, 200, { ok: true, status: 'rejected' });
    }
    /* تأكيد: لازم الميعاد يكون فاضي لسه */
    const slot = centerSlots(center.id, r.date, r.id).find(x => x.time === r.time);
    if (!slot || !slot.ok) return fail(res, 409, 'الميعاد ده بقى مشغول — غيّره من المواعيد أو ارفض الطلب');
    const apptId = uid('apt-');
    const appt = {
      id: apptId, patientId: '', guestName: r.child_name, guestPhone: r.phone,
      guestGovernorate: r.governorate || '', guestCity: r.city || '', guestAddress: r.address || '',
      date: r.date, time: r.time, type: 'جلسة أولى', staffId: '', fee: 0, status: 'booked',
      notes: r.note || '', source: 'parent-booking', bookingId: r.id,
      createdAt: nowISO(), updatedAt: nowISO()
    };
    db.prepare(`INSERT INTO tenant_data(center_id,kind,id,payload,updated_at) VALUES(?,?,?,?,?)
                ON CONFLICT(center_id,kind,id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at`)
      .run(center.id, 'appointments', apptId, JSON.stringify(appt), nowISO());
    db.prepare("UPDATE booking_requests SET status='confirmed', decided_at=?, decided_by=?, appointment_id=? WHERE id=?")
      .run(nowISO(), user.id, apptId, r.id);
    db.prepare('UPDATE centers SET rev = rev + 1 WHERE id = ?').run(center.id);
    return send(res, 200, { ok: true, status: 'confirmed', appointment_id: apptId });
  }

  if (p === '/api/library/meta' && method === 'GET') {
    return send(res, 200, {
      total: LIBRARY.total, counts: LIBRARY.counts, domains: LIBRARY.domains,
      note: LIBRARY.note, source: LIBRARY.source
    });
  }

  if (p === '/api/library' && method === 'GET') {
    const q = libNorm(url.searchParams.get('q') || '');
    const ty = String(url.searchParams.get('ty') || '');
    const dm = String(url.searchParams.get('dm') || '');
    const limit = Math.min(100, Math.max(10, Number(url.searchParams.get('limit') || 30)));
    const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
    let list = LIBRARY.items;
    if (ty) list = list.filter(x => x.tyl === ty);
    if (dm) list = list.filter(x => x.dm === dm);
    if (q) list = list.filter(x => x.hay.indexOf(q) > -1);
    const page = list.slice(offset, offset + limit).map(x => ({ id: x.id, t: x.t, ty: x.ty, tyl: x.tyl, dm: x.dm }));
    return send(res, 200, { total: list.length, offset: offset, limit: limit, items: page });
  }

  let libItem = /^\/api\/library\/item\/([\w-]+)$/.exec(p);
  if (libItem && method === 'GET') {
    const it = LIBRARY.byId.get(libItem[1]);
    if (!it) return fail(res, 404, 'النص غير موجود');
    return send(res, 200, { item: { id: it.id, t: it.t, ty: it.ty, tyl: it.tyl, dm: it.dm } });
  }

  if (p === '/api/data' && method === 'PUT') {
    if (center.status !== 'active') return fail(res, 403, 'المركز موقوف — تواصل مع إدارة المنصة');
    const b = await readBody(req);
    if (b.settings) {
      db.prepare('INSERT INTO tenant_data(center_id,kind,id,payload,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(center_id,kind,id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at')
        .run(center.id, 'settings', 'settings', JSON.stringify(b.settings), nowISO());
    }
    const written = saveTenantData(center.id, b.data || {}, b.deleted || {});
    db.prepare('UPDATE centers SET rev = rev + 1 WHERE id = ?').run(center.id);
    return send(res, 200, { ok: true, written, rev: center.rev + 1 });
  }

  if (p === '/api/users' && method === 'GET') {
    const rows = db.prepare('SELECT id,name,email,phone,role,active,created_at FROM users WHERE center_id = ? ORDER BY created_at').all(center.id);
    return send(res, 200, { users: rows });
  }
  if (p === '/api/users' && method === 'POST') {
    if (user.role !== 'owner') return fail(res, 403, 'إضافة المستخدمين للمسؤول فقط');
    if (!centerFeatures(center).includes('accounts')) return fail(res, 403, 'إدارة الحسابات ضمن الاشتراك الشهري');
    const b = await readBody(req);
    const email = String(b.email || '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(res, 400, 'الإيميل غير صحيح');
    if (String(b.password || '').length < 6) return fail(res, 400, 'كلمة السر ٦ حروف على الأقل');
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) return fail(res, 409, 'الإيميل مستخدم');
    const role = ['owner', 'manager', 'specialist', 'reception'].includes(b.role) ? b.role : 'specialist';
    const { salt, hash } = hashPassword(String(b.password));
    const id = uid('usr-');
    db.prepare('INSERT INTO users(id,center_id,name,email,phone,role,pass_hash,pass_salt,active,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(id, center.id, String(b.name || '').trim() || email, email, String(b.phone || ''), role, hash, salt, 1, nowISO());
    return send(res, 201, { ok: true, id });
  }
  const userMatch = p.match(/^\/api\/users\/([\w-]+)$/);
  if (userMatch && method === 'PATCH') {
    if (user.role !== 'owner') return fail(res, 403, 'التعديل للمسؤول فقط');
    if (!centerFeatures(center).includes('accounts')) return fail(res, 403, 'إدارة الحسابات ضمن الاشتراك الشهري');
    const target = db.prepare('SELECT * FROM users WHERE id = ? AND center_id = ?').get(userMatch[1], center.id);
    if (!target) return fail(res, 404, 'المستخدم غير موجود');
    const b = await readBody(req);
    if (b.name !== undefined) db.prepare('UPDATE users SET name = ? WHERE id = ?').run(String(b.name), target.id);
    if (b.phone !== undefined) db.prepare('UPDATE users SET phone = ? WHERE id = ?').run(String(b.phone), target.id);
    if (b.role && ['owner', 'manager', 'specialist', 'reception'].includes(b.role) && target.id !== user.id)
      db.prepare('UPDATE users SET role = ? WHERE id = ?').run(b.role, target.id);
    if (b.active !== undefined && target.id !== user.id)
      db.prepare('UPDATE users SET active = ? WHERE id = ?').run(b.active ? 1 : 0, target.id);
    if (b.password && String(b.password).length >= 6) {
      const { salt, hash } = hashPassword(String(b.password));
      db.prepare('UPDATE users SET pass_hash = ?, pass_salt = ? WHERE id = ?').run(hash, salt, target.id);
    }
    return send(res, 200, { ok: true });
  }

  /* billing for the center */
  if (p === '/api/billing' && method === 'GET') {
    const sub = activeSubscription(center.id);
    const orders = db.prepare('SELECT * FROM orders WHERE center_id = ? ORDER BY created_at DESC LIMIT 50').all(center.id);
    return send(res, 200, {
      plan: sub ? { id: sub.plan_id, name: sub.plan_name, code: sub.plan_code, price: sub.plan_price, ends: sub.current_period_end } : null,
      addons: centerAddons(center.id).map(a => ({ id: a.addon_id, name: a.name, code: a.code, ends: a.expires_at })),
      orders, features: centerFeatures(center), status: center.status,
      payment_provider: getSetting('payment_provider', '')
    });
  }
  if (p === '/api/orders' && method === 'POST') {
    if (user.role !== 'owner' && user.role !== 'manager') return fail(res, 403, 'الطلب للمسؤول فقط');
    const b = await readBody(req);
    const kind = b.kind === 'addon' ? 'addon' : 'plan';
    const refId = String(b.ref_id || '');
    let label = '', amount = null, currency = getSetting('currency', 'EGP');
    if (kind === 'plan') {
      const plan = planById(refId);
      if (!plan) return fail(res, 404, 'الخطة غير موجودة');
      if (plan.code === 'free') return fail(res, 400, 'الخطة المجانية مفعّلة بالفعل');
      label = plan.name; amount = plan.price; currency = plan.currency || currency;
    } else {
      const addon = db.prepare('SELECT * FROM addons WHERE id = ?').get(refId);
      if (!addon) return fail(res, 404, 'البرنامج غير موجود');
      label = addon.name; amount = addon.price; currency = addon.currency || currency;
    }
    if (amount == null) return fail(res, 400, 'السعر لسه ما اتحددش — إدارة المنصة هتحدده');
    const id = uid('ord-');
    db.prepare('INSERT INTO orders(id,center_id,kind,ref_id,label,amount,currency,status,note,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(id, center.id, kind, refId, label, amount, currency, 'pending', String(b.note || ''), nowISO());
    return send(res, 201, { ok: true, order_id: id, status: 'pending', amount, currency, payment_provider: getSetting('payment_provider', '') });
  }

  return fail(res, 404, 'not_found');
}

function publicUser(u) { return { id: u.id, name: u.name, email: u.email, role: u.role, center_id: u.center_id }; }
function publicCenter(c) { return { id: c.id, name: c.name, status: c.status, address: c.address, phones: c.phones }; }

/* create a center + its owner user + free subscription + seeded tenant data */
function provisionCenter({ name, person, email, password, phones, address }) {
  const centerId = uid('ctr-');
  const userId = uid('usr-');
  const createdAt = nowISO();
  db.prepare('INSERT INTO centers(id,name,slug,address,phones,status,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(centerId, name, centerId.slice(-8), String(address || ''), String(phones || ''), 'active', createdAt);
  const { salt, hash } = hashPassword(password);
  db.prepare('INSERT INTO users(id,center_id,name,email,phone,role,pass_hash,pass_salt,active,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(userId, centerId, person, String(email).toLowerCase(), String(phones || ''), 'owner', hash, salt, 1, createdAt);
  const free = db.prepare("SELECT id FROM plans WHERE code = 'free'").get() || db.prepare('SELECT id FROM plans ORDER BY price LIMIT 1').get();
  db.prepare('INSERT INTO subscriptions(id,center_id,plan_id,status,started_at,current_period_end,note) VALUES(?,?,?,?,?,?,?)')
    .run(uid('sub-'), centerId, free.id, 'active', createdAt, null, 'خطة مجانية');
  saveTenantData(centerId, { scales: seedScales() }, null);
  const settingsRow = db.prepare("SELECT 1 FROM tenant_data WHERE center_id = ? AND kind = 'settings'").get(centerId);
  if (!settingsRow) {
    db.prepare('INSERT INTO tenant_data(center_id,kind,id,payload,updated_at) VALUES(?,?,?,?,?)')
      .run(centerId, 'settings', 'settings', JSON.stringify(defaultSettings({ name, address, phones })), createdAt);
  }
  return { centerId, userId };
}

/* ------------------------------------------------------------------ admin api */
async function adminApi(req, res, url, admin) {
  const p = url.pathname;
  const method = req.method;

  if (p === '/api/admin/me') return send(res, 200, { admin: { id: admin.id, email: admin.email, name: admin.name } });

  if (p === '/api/admin/overview' && method === 'GET') {
    const centers = db.prepare('SELECT * FROM centers ORDER BY created_at DESC').all().map(c => {
      const sub = activeSubscription(c.id);
      const users = db.prepare('SELECT COUNT(*) AS n FROM users WHERE center_id = ?').get(c.id).n;
      const patients = db.prepare("SELECT COUNT(*) AS n FROM tenant_data WHERE center_id = ? AND kind = 'patients'").get(c.id).n;
      return {
        id: c.id, name: c.name, status: c.status, created_at: c.created_at,
        plan: sub ? sub.plan_name : '—', plan_id: sub ? sub.plan_id : null,
        addons: centerAddons(c.id).map(a => a.name), users, patients
      };
    });
    const orders = db.prepare('SELECT o.*, c.name AS center_name FROM orders o JOIN centers c ON c.id = o.center_id ORDER BY o.created_at DESC LIMIT 100').all();
    const plans = db.prepare('SELECT * FROM plans ORDER BY sort').all().map(x => Object.assign({}, x, { features: parseJSON(x.features, []) }));
    const addons = db.prepare('SELECT * FROM addons').all().map(x => Object.assign({}, x, { features: parseJSON(x.features, []) }));
    return send(res, 200, {
      centers, orders, plans, addons, features: FEATURES,
      settings: {
        platform_name: getSetting('platform_name', 'قادرون باختلاف'),
        currency: getSetting('currency', 'EGP'), trial_days: getSetting('trial_days', 0),
        payment_provider: getSetting('payment_provider', '')
      },
      stats: {
        centers: centers.length,
        active: centers.filter(c => c.status === 'active').length,
        suspended: centers.filter(c => c.status === 'suspended').length,
        pending_orders: orders.filter(o => o.status === 'pending').length
      }
    });
  }

  const centerStatus = p.match(/^\/api\/admin\/centers\/([\w-]+)\/status$/);
  if (centerStatus && method === 'POST') {
    const b = await readBody(req);
    const status = b.status === 'suspended' ? 'suspended' : 'active';
    db.prepare('UPDATE centers SET status = ? WHERE id = ?').run(status, centerStatus[1]);
    return send(res, 200, { ok: true });
  }
  const centerPlan = p.match(/^\/api\/admin\/centers\/([\w-]+)\/plan$/);
  if (centerPlan && method === 'POST') {
    const b = await readBody(req);
    const plan = planById(String(b.plan_id || ''));
    if (!plan) return fail(res, 404, 'الخطة غير موجودة');
    db.prepare("UPDATE subscriptions SET status = 'ended' WHERE center_id = ?").run(centerPlan[1]);
    db.prepare('INSERT INTO subscriptions(id,center_id,plan_id,status,started_at,current_period_end,note) VALUES(?,?,?,?,?,?,?)')
      .run(uid('sub-'), centerPlan[1], plan.id, 'active', nowISO(), b.period_end || null, 'تغيير من لوحة المدير');
    return send(res, 200, { ok: true });
  }
  const centerAddon = p.match(/^\/api\/admin\/centers\/([\w-]+)\/addon$/);
  if (centerAddon && method === 'POST') {
    const b = await readBody(req);
    const addon = db.prepare('SELECT * FROM addons WHERE id = ?').get(String(b.addon_id || ''));
    if (!addon) return fail(res, 404, 'البرنامج غير موجود');
    if (b.active === false) {
      db.prepare("UPDATE center_addons SET status = 'ended' WHERE center_id = ? AND addon_id = ?").run(centerAddon[1], addon.id);
    } else {
      db.prepare('INSERT INTO center_addons(id,center_id,addon_id,status,purchased_at,expires_at) VALUES(?,?,?,?,?,?)')
        .run(uid('ca-'), centerAddon[1], addon.id, 'active', nowISO(), b.expires_at || null);
    }
    return send(res, 200, { ok: true });
  }

  const planMatch = p.match(/^\/api\/admin\/plans\/([\w-]+)$/);
  if (planMatch && method === 'POST') {
    const b = await readBody(req);
    const plan = planById(planMatch[1]);
    if (!plan) return fail(res, 404, 'الخطة غير موجودة');
    const price = b.price === '' || b.price == null ? null : Number(b.price);
    db.prepare('UPDATE plans SET name = ?, tagline = ?, price = ?, features = ?, active = ? WHERE id = ?')
      .run(b.name != null ? String(b.name) : plan.name, b.tagline != null ? String(b.tagline) : plan.tagline,
        price, json(Array.isArray(b.features) ? b.features : parseJSON(plan.features, [])),
        b.active === undefined ? plan.active : (b.active ? 1 : 0), plan.id);
    return send(res, 200, { ok: true });
  }

  const addonMatch = p.match(/^\/api\/admin\/addons\/([\w-]+)$/);
  if (addonMatch && method === 'POST') {
    const b = await readBody(req);
    const addon = db.prepare('SELECT * FROM addons WHERE id = ?').get(addonMatch[1]);
    if (!addon) return fail(res, 404, 'البرنامج غير موجود');
    const price = b.price === '' || b.price == null ? null : Number(b.price);
    db.prepare('UPDATE addons SET name = ?, description = ?, price = ?, features = ?, active = ? WHERE id = ?')
      .run(b.name != null ? String(b.name) : addon.name, b.description != null ? String(b.description) : addon.description,
        price, json(Array.isArray(b.features) ? b.features : parseJSON(addon.features, [])),
        b.active === undefined ? addon.active : (b.active ? 1 : 0), addon.id);
    return send(res, 200, { ok: true });
  }

  const orderMatch = p.match(/^\/api\/admin\/orders\/([\w-]+)\/(paid|cancel)$/);
  if (orderMatch && method === 'POST') {
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderMatch[1]);
    if (!order) return fail(res, 404, 'الطلب غير موجود');
    if (orderMatch[2] === 'cancel') {
      db.prepare("UPDATE orders SET status = 'canceled' WHERE id = ?").run(order.id);
      return send(res, 200, { ok: true });
    }
    db.prepare("UPDATE orders SET status = 'paid', paid_at = ? WHERE id = ?").run(nowISO(), order.id);
    if (order.kind === 'plan' && order.ref_id) {
      db.prepare("UPDATE subscriptions SET status = 'ended' WHERE center_id = ?").run(order.center_id);
      db.prepare('INSERT INTO subscriptions(id,center_id,plan_id,status,started_at,current_period_end,note) VALUES(?,?,?,?,?,?,?)')
        .run(uid('sub-'), order.center_id, order.ref_id, 'active', nowISO(),
          new Date(Date.now() + 30 * 864e5).toISOString(), 'دفع طلب ' + order.id);
    }
    if (order.kind === 'addon' && order.ref_id) {
      db.prepare('INSERT INTO center_addons(id,center_id,addon_id,status,purchased_at,expires_at) VALUES(?,?,?,?,?,?)')
        .run(uid('ca-'), order.center_id, order.ref_id, 'active', nowISO(),
          new Date(Date.now() + 30 * 864e5).toISOString());
    }
    return send(res, 200, { ok: true });
  }

  if (p === '/api/admin/settings' && method === 'POST') {
    const b = await readBody(req);
    if (b.currency) setSetting('currency', String(b.currency));
    if (b.trial_days !== undefined) setSetting('trial_days', Number(b.trial_days) || 0);
    if (b.payment_provider !== undefined) setSetting('payment_provider', String(b.payment_provider || ''));
    if (b.platform_name !== undefined) setSetting('platform_name', String(b.platform_name || '').trim() || 'قادرون باختلاف');
    return send(res, 200, { ok: true });
  }

  return fail(res, 404, 'not_found');
}

/* keep working demo logins: the free instance has no disk, so the database is
   recreated on every boot/restart and the demo centers must come back with it */
function planIdByCode(code) {
  const p = db.prepare('SELECT id FROM plans WHERE code = ?').get(code);
  return p ? p.id : null;
}
function setCenterPlan(centerId, code) {
  const pid = planIdByCode(code);
  if (!pid) return;
  const cur = activeSubscription(centerId);
  if (cur && cur.plan_id === pid) return;
  db.prepare("UPDATE subscriptions SET status = 'ended' WHERE center_id = ? AND status = 'active'").run(centerId);
  db.prepare('INSERT INTO subscriptions(id,center_id,plan_id,status,started_at,current_period_end,note) VALUES(?,?,?,?,?,?,?)')
    .run(uid('sub-'), centerId, pid, 'active', nowISO(), null, 'مركز تجريبي (ديمو)');
}

/* بيانات تجريبية عشان المنصة تبان مليانة — بتتحط مرة واحدة بس */
function seedDemoData(centerId) {
  const has = db.prepare("SELECT COUNT(*) AS n FROM tenant_data WHERE center_id = ? AND kind = 'patients'").get(centerId).n;
  if (has) return;
  const pad2 = n => String(n).padStart(2, '0');
  const day = (offset) => {
    const d = new Date(Date.now() + offset * 864e5);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  };
  const put = (kind, row) => db.prepare(`INSERT INTO tenant_data(center_id,kind,id,payload,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(center_id,kind,id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at`)
    .run(centerId, kind, row.id, JSON.stringify(row), nowISO());
  const mk = (name, code, birth, guardian, phone, fee, diagnosis) => ({
    id: uid('pat-'), code: code, name: name, birth: birth, guardian: guardian, phone: phone, altPhone: '',
    address: 'بلقاس', staffId: '', fee: fee, diagnosis: diagnosis, notes: '', archived: false,
    createdAt: nowISO(), updatedAt: nowISO()
  });
  const patients = [
    mk('أحمد محمود', '1001', '2019-03-14', 'محمود أحمد', '01011112222', 150, 'تأخر في النطق'),
    mk('مريم سيد', '1002', '2020-07-02', 'هبة سيد', '01122223333', 150, 'تأخر لغوي'),
    mk('يوسف خالد', '1003', '2018-11-21', 'خالد يوسف', '01233334444', 200, 'فرط حركة وتشتت'),
    mk('سلمى إبراهيم', '1004', '2017-05-09', 'إبراهيم سمير', '01555556666', 180, 'تعديل سلوك')
  ];
  patients.forEach(p => put('patients', p));
  const appts = [
    { p: patients[0], date: day(0), time: '16:00', type: 'جلسة تخاطب', fee: 150, status: 'booked' },
    { p: patients[1], date: day(0), time: '17:00', type: 'جلسة تخاطب', fee: 150, status: 'booked' },
    { p: patients[2], date: day(1), time: '11:00', type: 'جلسة تعديل سلوك', fee: 200, status: 'booked' }
  ];
  appts.forEach(a => put('appointments', {
    id: uid('apt-'), patientId: a.p.id, date: a.date, time: a.time, type: a.type, staffId: '',
    fee: a.fee, status: a.status, notes: '', createdAt: nowISO(), updatedAt: nowISO()
  }));
  const sess = [
    { p: patients[0], date: day(-1), time: '16:00', type: 'جلسة تخاطب', fee: 150, notes: 'تحسن في نطق الحروف' },
    { p: patients[1], date: day(-1), time: '17:00', type: 'جلسة تخاطب', fee: 150, notes: 'تدريب على المفردات' },
    { p: patients[3], date: day(-2), time: '18:00', type: 'جلسة تعديل سلوك', fee: 180, notes: 'التزام بالتعليمات' }
  ];
  sess.forEach(x => put('sessions', {
    id: uid('ses-'), patientId: x.p.id, staffId: '', date: x.date, time: x.time, type: x.type,
    attendance: 'present', fee: x.fee, notes: x.notes, createdAt: nowISO(), updatedAt: nowISO()
  }));
  put('payments', {
    id: uid('pay-'), patientId: patients[0].id, date: day(-1), amount: 300, method: 'كاش',
    note: 'دفعة جلسات', createdAt: nowISO(), updatedAt: nowISO()
  });
  /* علم البيانات التجريبية عشان البانر يظهر جوه المنصة */
  const st = db.prepare("SELECT payload FROM tenant_data WHERE center_id = ? AND kind = 'settings' AND id = 'settings'").get(centerId);
  const settings = st ? parseJSON(st.payload, {}) : defaultSettings({ name: '', address: '', phones: '' });
  settings.demo = true;
  db.prepare('INSERT INTO tenant_data(center_id,kind,id,payload,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(center_id,kind,id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at')
    .run(centerId, 'settings', 'settings', JSON.stringify(settings), nowISO());
}

function ensureDemoCenter({ email, password, name, person, phones, address, plan, withData }) {
  email = String(email).toLowerCase();
  let userId = null;
  const u = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (u) {
    userId = u.id;
  } else {
    const made = provisionCenter({ name: name, person: person, email: email, password: password, phones: phones, address: address });
    userId = made.userId;
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!user) return null;
  if (plan) setCenterPlan(user.center_id, plan);
  if (withData) seedDemoData(user.center_id);
  return user;
}

function seedDemoCenter() {
  /* ١) مركز الديمو القديم — على الاشتراك الشهري (pro) */
  const demoEmail = (process.env.DEMO_EMAIL || 'demo-center-2@qaderoon.test').toLowerCase();
  const demoPass = process.env.DEMO_PASSWORD || 'demo1234';
  if (demoPass.length >= 6) {
    ensureDemoCenter({
      email: demoEmail, password: demoPass,
      name: process.env.DEMO_CENTER || 'مركز نور للتخاطب',
      person: process.env.DEMO_NAME || 'د. سارة',
      phones: '01000000000', address: 'القاهرة', plan: 'pro', withData: false
    });
    /* لينك حجز ثابت للمركز التجريبي (الـid بيتغيّر مع كل تشغيل) */
    const demoSlug = process.env.DEMO_SLUG || 'demo';
    try {
      const u = db.prepare('SELECT center_id FROM users WHERE email = ?').get(demoEmail);
      if (u && !db.prepare('SELECT 1 FROM centers WHERE slug = ?').get(demoSlug)) {
        db.prepare('UPDATE centers SET slug = ? WHERE id = ?').run(demoSlug, u.center_id);
      }
    } catch (e) { /* ignore */ }
  }

  /* ٢) مركز دخول سهل لجابر — إيميل واضح وكلمة سر بسيطة، برضه على pro */
  const easyEmail = (process.env.DEMO_EASY_EMAIL || 'demo@qaderoon.test').toLowerCase();
  const easyPass = process.env.DEMO_EASY_PASSWORD || '123456';
  const easy = ensureDemoCenter({
    email: easyEmail, password: easyPass,
    name: process.env.DEMO_EASY_CENTER || 'مركز قادرون باختلاف للتخاطب',
    person: process.env.DEMO_EASY_NAME || 'د. جابر',
    phones: '01011194564', address: 'بلقاس - ميدان السعادة',
    plan: 'pro', withData: true
  });
  if (easy) {
    console.log('=== مركز ديمو كامل (pro) ===');
    console.log('الإيميل: ' + easyEmail);
    console.log('كلمة السر: ' + easyPass);
  }
}

try { seedDemoCenter(); } catch (e) { console.error('demo seed failed:', e.message); }
loadLibrary();

server.listen(PORT, () => {
  console.log(`قادرون باختلاف شغالة على http://localhost:${PORT}`);
});
