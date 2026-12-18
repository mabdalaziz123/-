'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { DatabaseSync, backup } = require('node:sqlite');

loadEnv(path.join(__dirname, '.env'));

const PORT = Math.max(1, parseInt(process.env.PORT || '3000', 10) || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const DB_PATH = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.join(__dirname, 'data', 'shop.db');
const BACKUP_DIR = process.env.BACKUP_DIR
  ? path.resolve(process.env.BACKUP_DIR)
  : path.join(path.dirname(DB_PATH), 'backups');
const BACKUP_KEEP = Math.max(1, parseInt(process.env.BACKUP_KEEP || '14', 10) || 14);
const AUTH_PIN = (process.env.AUTH_PIN || '').trim();
const INDEX_PATH = path.join(__dirname, 'index.html');
const MAX_BODY_BYTES = 1024 * 1024;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Load key=value pairs from a local .env file without overriding existing env vars.
 */
function loadEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
fs.mkdirSync(BACKUP_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    barcode TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    cost REAL NOT NULL DEFAULT 0,
    price REAL NOT NULL DEFAULT 0,
    s INTEGER NOT NULL DEFAULT 0,
    w INTEGER NOT NULL DEFAULT 0,
    min INTEGER NOT NULL DEFAULT 3,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sales (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    t INTEGER NOT NULL,
    total REAL NOT NULL,
    profit REAL NOT NULL,
    rate REAL NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sale_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
    product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    q INTEGER NOT NULL,
    price REAL NOT NULL,
    cost REAL NOT NULL
  );

  CREATE TABLE IF NOT EXISTS transfers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    t INTEGER NOT NULL,
    product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    dir TEXT NOT NULL CHECK(dir IN ('ws', 'sw')),
    q INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_sales_t ON sales(t DESC, id DESC);
  CREATE INDEX IF NOT EXISTS idx_sale_items_sale ON sale_items(sale_id);
`);

/**
 * Run a synchronous callback inside an IMMEDIATE SQLite transaction.
 */
function withTransaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw err;
  }
}

const stmtGetSetting = db.prepare('SELECT value FROM settings WHERE key = ?');
const stmtSetSetting = db.prepare(
  'INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
);

function getSetting(key, fallback = null) {
  const row = stmtGetSetting.get(key);
  return row ? row.value : fallback;
}

// Seed initial defaults once on a brand-new database.
withTransaction(() => {
  if (getSetting('rate') === null) {
    stmtSetSetting.run('rate', '150');
  }
  if (getSetting('session_secret') === null) {
    stmtSetSetting.run('session_secret', crypto.randomBytes(32).toString('hex'));
  }
  if (getSetting('seeded') === null) {
    const countRow = db.prepare('SELECT COUNT(*) AS c FROM products').get();
    if (countRow.c === 0) {
      const now = Date.now();
      const ins = db.prepare(
        'INSERT INTO products(barcode, name, cost, price, s, w, min, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)'
      );
      ins.run('1001', 'فنجان قهوة', 0.6, 150, 24, 120, 10, now);
      ins.run('1002', 'طقم صحون 12 قطعة', 9, 1600, 4, 15, 3, now);
      ins.run('1003', 'صينية تقديم', 3.5, 520, 2, 10, 3, now);
    }
    stmtSetSetting.run('seeded', '1');
  }
});

const SESSION_SECRET = (process.env.SESSION_SECRET || '').trim() || getSetting('session_secret');

function todayStamp() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function listBackups() {
  if (!fs.existsSync(BACKUP_DIR)) return [];
  return fs
    .readdirSync(BACKUP_DIR)
    .filter((name) => /^shop-\d{4}-\d{2}-\d{2}\.db$/.test(name))
    .sort()
    .reverse();
}

function getBackupInfo() {
  const files = listBackups();
  let lastBackupAt = null;
  if (files.length) {
    try {
      const st = fs.statSync(path.join(BACKUP_DIR, files[0]));
      lastBackupAt = st.mtimeMs;
    } catch {}
  }
  return {
    backupCount: files.length,
    lastBackupAt,
    latestFile: files[0] || null
  };
}

let backupInFlight = null;

/**
 * Create a consistent online SQLite backup and prune backups older than BACKUP_KEEP.
 */
async function runBackup(force = true) {
  if (backupInFlight) return backupInFlight;
  backupInFlight = (async () => {
    const filename = `shop-${todayStamp()}.db`;
    const dest = path.join(BACKUP_DIR, filename);
    if (!force && fs.existsSync(dest)) {
      return getBackupInfo();
    }
    const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
    try {
      await backup(db, tmp);
      fs.renameSync(tmp, dest);
      const files = listBackups();
      for (const old of files.slice(BACKUP_KEEP)) {
        try {
          fs.unlinkSync(path.join(BACKUP_DIR, old));
        } catch {}
      }
      return getBackupInfo();
    } finally {
      if (fs.existsSync(tmp)) {
        try {
          fs.unlinkSync(tmp);
        } catch {}
      }
    }
  })();

  try {
    return await backupInFlight;
  } finally {
    backupInFlight = null;
  }
}

function scheduleDailyBackup() {
  runBackup(false).catch((err) => console.error('Initial backup failed:', err));
  const timer = setInterval(() => {
    runBackup(false).catch((err) => console.error('Daily backup failed:', err));
  }, 60 * 60 * 1000);
  timer.unref();
}

function getState() {
  const rate = Number(getSetting('rate', '150')) || 150;
  const products = db
    .prepare('SELECT id, barcode, name, cost, price, s, w, min FROM products ORDER BY id ASC')
    .all();

  const salesRows = db
    .prepare('SELECT id, t, total, profit, rate FROM sales ORDER BY t DESC, id DESC LIMIT 500')
    .all();

  const itemRows = db
    .prepare(
      `WITH recent AS (
        SELECT id FROM sales ORDER BY t DESC, id DESC LIMIT 500
      )
      SELECT si.sale_id, si.name, si.q, si.price, si.cost
      FROM sale_items si
      JOIN recent r ON r.id = si.sale_id
      ORDER BY si.id ASC`
    )
    .all();

  const itemsBySale = new Map();
  for (const row of itemRows) {
    let list = itemsBySale.get(row.sale_id);
    if (!list) {
      list = [];
      itemsBySale.set(row.sale_id, list);
    }
    list.push({ n: row.name, q: row.q, price: row.price, cost: row.cost });
  }

  const sales = salesRows.map((s) => ({
    id: s.id,
    t: s.t,
    total: s.total,
    profit: s.profit,
    rate: s.rate,
    items: itemsBySale.get(s.id) || []
  }));

  const transfers = db
    .prepare('SELECT id, t, product_id, name, dir, q FROM transfers ORDER BY t DESC, id DESC LIMIT 25')
    .all();

  return {
    rate,
    products,
    sales,
    transfers,
    meta: {
      authRequired: Boolean(AUTH_PIN),
      ...getBackupInfo()
    }
  };
}

function sha256Buf(str) {
  return crypto.createHash('sha256').update(String(str)).digest();
}

function signSession(exp) {
  const payload = String(exp);
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function verifySession(token) {
  if (!token || typeof token !== 'string') return false;
  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const exp = Number(payload);
  if (!Number.isFinite(exp) || Date.now() >= exp) return false;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function parseCookies(req) {
  const raw = req.headers.cookie;
  const out = {};
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function isAuthenticated(req) {
  if (!AUTH_PIN) return true;
  const cookies = parseCookies(req);
  return verifySession(cookies.sid);
}

function isHttpsReq(req) {
  const fwd = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  return Boolean(req.socket.encrypted || fwd === 'https');
}

function getClientIp(req) {
  const remote = req.socket.remoteAddress || 'unknown';
  if ((remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1') && req.headers['x-forwarded-for']) {
    return String(req.headers['x-forwarded-for']).split(',')[0].trim();
  }
  return remote;
}

const loginFailures = new Map();

function checkRateLimit(ip) {
  const now = Date.now();
  const entry = loginFailures.get(ip);
  if (!entry) return true;
  if (now - entry.first > 15 * 60 * 1000) {
    loginFailures.delete(ip);
    return true;
  }
  return entry.count < 10;
}

function recordLoginFailure(ip) {
  const now = Date.now();
  const entry = loginFailures.get(ip);
  if (!entry || now - entry.first > 15 * 60 * 1000) {
    loginFailures.set(ip, { count: 1, first: now });
  } else {
    entry.count++;
  }
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, 'حجم الطلب كبير جدًا'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'تنسيق البيانات غير صالح'));
      }
    });
    req.on('error', () => reject(new HttpError(400, 'تعذر قراءة الطلب')));
  });
}

function parseNonNegNum(val, label) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) {
    throw new HttpError(400, `قيمة غير صالحة لـ ${label}`);
  }
  return n;
}

function parseNonNegInt(val, label) {
  const n = Number(val);
  if (!Number.isInteger(n) || n < 0) {
    throw new HttpError(400, `عدد غير صالح لـ ${label}`);
  }
  return n;
}

function validateProductPayload(body) {
  const barcode = String(body.barcode || '').trim();
  const name = String(body.name || '').trim();
  if (!barcode || !name) {
    throw new HttpError(400, 'الباركود والاسم مطلوبان');
  }
  return {
    barcode,
    name,
    cost: parseNonNegNum(body.cost ?? 0, 'رأس المال'),
    price: parseNonNegNum(body.price ?? 0, 'سعر البيع'),
    s: parseNonNegInt(body.s ?? 0, 'كمية المحل'),
    w: parseNonNegInt(body.w ?? 0, 'كمية المستودع'),
    min: parseNonNegInt(body.min ?? 3, 'حد التنبيه')
  };
}

function handleSqliteConstraint(err) {
  if (err && String(err.message || '').includes('UNIQUE')) {
    return new HttpError(409, 'هذا الباركود مستخدم لمنتج آخر');
  }
  return err;
}

function escHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function csvCell(v) {
  if (typeof v === 'number') {
    return Number.isFinite(v) ? String(v) : '0';
  }
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  return `"${s.replace(/"/g, '""')}"`;
}

function fmtNum(n, dec = 0) {
  return Number(n || 0).toLocaleString('en-US', {
    minimumFractionDigits: dec,
    maximumFractionDigits: dec
  });
}

/**
 * Build a CSV (UTF-8 BOM) or printable HTML stocktake sheet for shop/warehouse/all.
 */
function buildInventoryExport(scope, onlyLow, format) {
  const validScope = scope === 'warehouse' || scope === 'shop' ? scope : 'all';
  const rate = Number(getSetting('rate', '150')) || 150;
  let rows = db
    .prepare('SELECT id, barcode, name, cost, price, s, w, min FROM products ORDER BY name COLLATE NOCASE ASC, id ASC')
    .all();
  if (onlyLow) {
    rows = rows.filter((p) => (validScope === 'warehouse' ? p.w === 0 : p.s <= p.min));
  }

  let totalQty = 0;
  let totalShop = 0;
  let totalWh = 0;
  let totalCostUsd = 0;
  let totalSaleSyp = 0;

  const enriched = rows.map((p) => {
    const qty = validScope === 'warehouse' ? p.w : validScope === 'shop' ? p.s : p.s + p.w;
    const costUsd = qty * p.cost;
    const saleSyp = qty * p.price;
    totalQty += qty;
    totalShop += p.s;
    totalWh += p.w;
    totalCostUsd += costUsd;
    totalSaleSyp += saleSyp;
    return {
      ...p,
      qty,
      costUsd,
      saleSyp,
      status: p.s <= p.min ? (p.w > 0 ? 'نقص (متوفر بالمستودع)' : 'نقص') : 'متوفر'
    };
  });

  if (format === 'csv') {
    const lines = [];
    if (validScope === 'warehouse') {
      lines.push(
        ['الباركود', 'اسم المنتج', 'كمية المستودع', 'العد الفعلي', 'الفرق', 'رأس المال ($)', 'إجمالي رأس المال ($)', 'سعر البيع (ل.س)'].map(csvCell).join(',')
      );
      for (const p of enriched) {
        lines.push(
          [p.barcode, p.name, p.w, '', '', p.cost, Number(p.costUsd.toFixed(2)), p.price].map(csvCell).join(',')
        );
      }
      lines.push(['الإجمالي', `${enriched.length} صنف`, totalWh, '', '', '', Number(totalCostUsd.toFixed(2)), ''].map(csvCell).join(','));
    } else if (validScope === 'shop') {
      lines.push(
        ['الباركود', 'اسم المنتج', 'كمية المحل', 'حد التنبيه', 'الحالة', 'العد الفعلي', 'الفرق', 'رأس المال ($)', 'سعر البيع (ل.س)', 'إجمالي قيمة البيع (ل.س)'].map(csvCell).join(',')
      );
      for (const p of enriched) {
        lines.push(
          [p.barcode, p.name, p.s, p.min, p.status, '', '', p.cost, p.price, Math.round(p.saleSyp)].map(csvCell).join(',')
        );
      }
      lines.push(
        ['الإجمالي', `${enriched.length} صنف`, totalShop, '', '', '', '', Number(totalCostUsd.toFixed(2)), '', Math.round(totalSaleSyp)].map(csvCell).join(',')
      );
    } else {
      lines.push(
        ['الباركود', 'اسم المنتج', 'كمية المحل', 'كمية المستودع', 'الإجمالي', 'حد التنبيه', 'الحالة', 'العد الفعلي', 'رأس المال ($)', 'إجمالي رأس المال ($)', 'سعر البيع (ل.س)', 'إجمالي قيمة البيع (ل.س)'].map(csvCell).join(',')
      );
      for (const p of enriched) {
        lines.push(
          [p.barcode, p.name, p.s, p.w, p.qty, p.min, p.status, '', p.cost, Number(p.costUsd.toFixed(2)), p.price, Math.round(p.saleSyp)].map(csvCell).join(',')
        );
      }
      lines.push(
        ['الإجمالي', `${enriched.length} صنف`, totalShop, totalWh, totalQty, '', '', '', '', Number(totalCostUsd.toFixed(2)), '', Math.round(totalSaleSyp)].map(csvCell).join(',')
      );
    }
    return {
      contentType: 'text/csv; charset=utf-8',
      filename: `inventory-${validScope}-${todayStamp()}.csv`,
      body: '\uFEFF' + lines.join('\r\n')
    };
  }

  const title =
    validScope === 'warehouse'
      ? 'قائمة جرد المستودع'
      : validScope === 'shop'
        ? 'قائمة جرد المحل'
        : 'قائمة جرد شاملة (المحل والمستودع)';
  const nowStr = new Date().toLocaleString('en-GB', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
  const totalCostSyp = totalCostUsd * rate;

  const headCols =
    validScope === 'warehouse'
      ? '<th>#</th><th>الباركود</th><th>اسم المنتج</th><th>بالمستودع</th><th>العد الفعلي</th><th>التكلفة ($)</th><th>الإجمالي ($)</th><th>ملاحظات</th>'
      : validScope === 'shop'
        ? '<th>#</th><th>الباركود</th><th>اسم المنتج</th><th>بالمحل</th><th>الحالة</th><th>العد الفعلي</th><th>البيع (ل.س)</th><th>ملاحظات</th>'
        : '<th>#</th><th>الباركود</th><th>اسم المنتج</th><th>محل</th><th>مستودع</th><th>الإجمالي</th><th>العد الفعلي</th><th>التكلفة ($)</th><th>البيع (ل.س)</th><th>ملاحظات</th>';

  const bodyRows = enriched
    .map((p, idx) => {
      if (validScope === 'warehouse') {
        return `<tr><td>${idx + 1}</td><td class="num">${escHtml(p.barcode)}</td><td>${escHtml(p.name)}</td><td class="num"><b>${p.w}</b></td><td class="blank"></td><td class="num">${fmtNum(p.cost, 2)}</td><td class="num">${fmtNum(p.costUsd, 2)}</td><td class="blank wide"></td></tr>`;
      }
      if (validScope === 'shop') {
        return `<tr><td>${idx + 1}</td><td class="num">${escHtml(p.barcode)}</td><td>${escHtml(p.name)}</td><td class="num"><b>${p.s}</b></td><td>${escHtml(p.status)}</td><td class="blank"></td><td class="num">${fmtNum(p.price)}</td><td class="blank wide"></td></tr>`;
      }
      return `<tr><td>${idx + 1}</td><td class="num">${escHtml(p.barcode)}</td><td>${escHtml(p.name)}</td><td class="num">${p.s}</td><td class="num">${p.w}</td><td class="num"><b>${p.qty}</b></td><td class="blank"></td><td class="num">${fmtNum(p.cost, 2)}</td><td class="num">${fmtNum(p.price)}</td><td class="blank wide"></td></tr>`;
    })
    .join('');

  const csvLink = `/api/inventory/export?scope=${validScope}&format=csv${onlyLow ? '&onlyLow=1' : ''}`;
  const html = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escHtml(title)} - ${todayStamp()}</title>
<style>
*{box-sizing:border-box}
body{margin:0;padding:18px;font:14px/1.5 system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif;color:#1d1d1b;background:#fff}
.bar{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px;padding-bottom:12px;border-bottom:1px solid #e2e0d8}
.bar button,.bar a{font:inherit;padding:8px 14px;border-radius:8px;border:1px solid #d5d2c8;background:#fff;color:#1d1d1b;text-decoration:none;cursor:pointer}
.bar .p{background:#0f6e56;color:#fff;border-color:#0f6e56;font-weight:600}
h1{margin:0 0 4px;font-size:20px}
.meta{color:#555;font-size:13px;margin-bottom:12px}
.sum{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px;margin-bottom:14px}
.box{border:1px solid #d5d2c8;border-radius:8px;padding:8px 10px;background:#faf9f6}
.box span{display:block;font-size:12px;color:#666}
.box b{font-size:15px}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{border:1px solid #cfccc2;padding:6px 8px;text-align:right;vertical-align:middle}
th{background:#f1efe9;font-weight:700}
tr:nth-child(even) td{background:#fcfbf8}
.num{direction:ltr;text-align:center;white-space:nowrap}
.blank{min-width:64px;background:#fff !important}
.wide{min-width:110px}
@media print{.noprint{display:none !important}body{padding:0}.box{background:#fff}}
</style>
</head>
<body>
<div class="bar noprint">
  <button class="p" onclick="window.print()">🖨️ طباعة / حفظ PDF</button>
  <a href="${csvLink}">📊 تنزيل Excel (CSV)</a>
  <button onclick="window.close();if(!window.closed)location.href='/'">↩️ رجوع</button>
</div>
<h1>${escHtml(title)}${onlyLow ? ' (النواقص فقط)' : ''}</h1>
<div class="meta">التاريخ: ${escHtml(nowStr)} · سعر الصرف: 1$ = ${fmtNum(rate)} ل.س · عدد الأصناف: ${enriched.length}</div>
<div class="sum">
  <div class="box"><span>إجمالي القطع</span><b>${fmtNum(totalQty)} قطعة</b></div>
  <div class="box"><span>إجمالي رأس المال</span><b>$${fmtNum(totalCostUsd, 2)} (${fmtNum(totalCostSyp)} ل.س)</b></div>
  <div class="box"><span>قيمة البيع التقديرية</span><b>${fmtNum(totalSaleSyp)} ل.س</b></div>
</div>
<table>
  <thead><tr>${headCols}</tr></thead>
  <tbody>${bodyRows || '<tr><td colspan="10" style="text-align:center">لا توجد منتجات مطابقة</td></tr>'}</tbody>
</table>
</body>
</html>`;

  return {
    contentType: 'text/html; charset=utf-8',
    filename: null,
    body: html
  };
}

async function handleApi(req, res, url) {
  const pathname = url.pathname;
  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/auth') {
    if (!AUTH_PIN) {
      return sendJson(res, 200, { ok: true });
    }
    const ip = getClientIp(req);
    if (!checkRateLimit(ip)) {
      throw new HttpError(429, 'محاولات كثيرة خاطئة، انتظر 15 دقيقة');
    }
    const body = await readJson(req);
    const pin = String(body.pin || '').trim();
    if (!pin || !crypto.timingSafeEqual(sha256Buf(pin), sha256Buf(AUTH_PIN))) {
      recordLoginFailure(ip);
      throw new HttpError(401, 'رمز الدخول غير صحيح');
    }
    loginFailures.delete(ip);
    const token = signSession(Date.now() + SESSION_TTL_MS);
    const sec = isHttpsReq(req) ? '; Secure' : '';
    return sendJson(
      res,
      200,
      { ok: true },
      {
        'Set-Cookie': `sid=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(
          SESSION_TTL_MS / 1000
        )}${sec}`
      }
    );
  }

  if (req.method === 'POST' && pathname === '/api/logout') {
    const sec = isHttpsReq(req) ? '; Secure' : '';
    return sendJson(
      res,
      200,
      { ok: true },
      { 'Set-Cookie': `sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${sec}` }
    );
  }

  if (!isAuthenticated(req)) {
    throw new HttpError(401, 'يجب تسجيل الدخول أولاً');
  }

  if (req.method === 'GET' && pathname === '/api/state') {
    return sendJson(res, 200, getState());
  }

  if (req.method === 'PUT' && pathname === '/api/rate') {
    const body = await readJson(req);
    const rate = Number(body.rate);
    if (!Number.isFinite(rate) || rate <= 0) {
      throw new HttpError(400, 'سعر الصرف يجب أن يكون أكبر من صفر');
    }
    stmtSetSetting.run('rate', String(rate));
    return sendJson(res, 200, { ok: true, state: getState() });
  }

  if (req.method === 'POST' && pathname === '/api/products') {
    const p = validateProductPayload(await readJson(req));
    try {
      const info = db
        .prepare(
          'INSERT INTO products(barcode, name, cost, price, s, w, min, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(p.barcode, p.name, p.cost, p.price, p.s, p.w, p.min, Date.now());
      return sendJson(res, 201, { ok: true, id: Number(info.lastInsertRowid), state: getState() });
    } catch (err) {
      throw handleSqliteConstraint(err);
    }
  }

  const prodMatch = pathname.match(/^\/api\/products\/(\d+)$/);
  if (prodMatch) {
    const id = Number(prodMatch[1]);
    if (req.method === 'PUT') {
      const p = validateProductPayload(await readJson(req));
      try {
        const info = db
          .prepare(
            'UPDATE products SET barcode = ?, name = ?, cost = ?, price = ?, s = ?, w = ?, min = ?, updated_at = ? WHERE id = ?'
          )
          .run(p.barcode, p.name, p.cost, p.price, p.s, p.w, p.min, Date.now(), id);
        if (info.changes === 0) throw new HttpError(404, 'المنتج غير موجود');
        return sendJson(res, 200, { ok: true, state: getState() });
      } catch (err) {
        throw handleSqliteConstraint(err);
      }
    }
    if (req.method === 'DELETE') {
      const info = db.prepare('DELETE FROM products WHERE id = ?').run(id);
      if (info.changes === 0) throw new HttpError(404, 'المنتج غير موجود');
      return sendJson(res, 200, { ok: true, state: getState() });
    }
  }

  if (req.method === 'POST' && pathname === '/api/transfer') {
    const body = await readJson(req);
    const id = Number(body.id);
    const q = Number(body.q);
    const dir = body.dir;
    if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(q) || q <= 0 || (dir !== 'ws' && dir !== 'sw')) {
      throw new HttpError(400, 'اختر منتجًا وكمية صحيحة');
    }
    const productName = withTransaction(() => {
      const row = db.prepare('SELECT id, name, s, w FROM products WHERE id = ?').get(id);
      if (!row) throw new HttpError(404, 'المنتج غير موجود');
      const avail = dir === 'ws' ? row.w : row.s;
      if (avail < q) throw new HttpError(409, 'الكمية غير متوفرة في المصدر');
      const now = Date.now();
      if (dir === 'ws') {
        db.prepare('UPDATE products SET w = w - ?, s = s + ?, updated_at = ? WHERE id = ?').run(q, q, now, id);
      } else {
        db.prepare('UPDATE products SET s = s - ?, w = w + ?, updated_at = ? WHERE id = ?').run(q, q, now, id);
      }
      db.prepare('INSERT INTO transfers(t, product_id, name, dir, q) VALUES(?, ?, ?, ?, ?)').run(
        now,
        id,
        row.name,
        dir,
        q
      );
      return row.name;
    });
    return sendJson(res, 200, { ok: true, name: productName, state: getState() });
  }

  if (req.method === 'POST' && pathname === '/api/sales') {
    const body = await readJson(req);
    const rawItems = Array.isArray(body.items) ? body.items : [];
    if (!rawItems.length) throw new HttpError(400, 'الفاتورة فارغة');

    // Merge duplicate product rows before checking stock atomically.
    const merged = new Map();
    for (const item of rawItems) {
      const id = Number(item.id);
      const q = Number(item.q);
      if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(q) || q <= 0) {
        throw new HttpError(400, 'بيانات الفاتورة غير صالحة');
      }
      merged.set(id, (merged.get(id) || 0) + q);
    }

    const summary = withTransaction(() => {
      const rate = Number(getSetting('rate', '150')) || 150;
      const now = Date.now();
      const getProd = db.prepare('SELECT id, name, cost, price, s FROM products WHERE id = ?');
      const updStock = db.prepare('UPDATE products SET s = s - ?, updated_at = ? WHERE id = ? AND s >= ?');
      let total = 0;
      let profit = 0;
      const resolved = [];

      for (const [id, q] of merged.entries()) {
        const p = getProd.get(id);
        if (!p) throw new HttpError(404, 'أحد المنتجات غير موجود في قاعدة البيانات');
        if (p.s < q) throw new HttpError(409, `الكمية أكبر من المتوفر في المحل: ${p.name}`);
        const resUpd = updStock.run(q, now, id, q);
        if (resUpd.changes === 0) throw new HttpError(409, `الكمية أكبر من المتوفر في المحل: ${p.name}`);
        total += q * p.price;
        profit += q * (p.price - p.cost * rate);
        resolved.push({ productId: p.id, name: p.name, q, price: p.price, cost: p.cost });
      }

      const saleInfo = db
        .prepare('INSERT INTO sales(t, total, profit, rate) VALUES(?, ?, ?, ?)')
        .run(now, total, profit, rate);
      const saleId = Number(saleInfo.lastInsertRowid);
      const insItem = db.prepare(
        'INSERT INTO sale_items(sale_id, product_id, name, q, price, cost) VALUES(?, ?, ?, ?, ?, ?)'
      );
      for (const it of resolved) {
        insItem.run(saleId, it.productId, it.name, it.q, it.price, it.cost);
      }
      return { total, profit };
    });

    return sendJson(res, 201, { ok: true, ...summary, state: getState() });
  }

  if (req.method === 'POST' && pathname === '/api/import') {
    const body = await readJson(req);
    const list = Array.isArray(body.products) ? body.products : [];
    const summary = withTransaction(() => {
      let added = 0;
      let skipped = 0;
      const now = Date.now();
      const exists = db.prepare('SELECT 1 FROM products WHERE barcode = ?');
      const ins = db.prepare(
        'INSERT INTO products(barcode, name, cost, price, s, w, min, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)'
      );
      for (const item of list) {
        const p = validateProductPayload(item);
        if (exists.get(p.barcode)) {
          skipped++;
          continue;
        }
        ins.run(p.barcode, p.name, p.cost, p.price, p.s, p.w, p.min, now);
        added++;
      }
      return { added, skipped };
    });
    return sendJson(res, 200, { ok: true, ...summary, state: getState() });
  }

  if (req.method === 'GET' && pathname === '/api/inventory/export') {
    const scope = url.searchParams.get('scope') || 'all';
    const format = url.searchParams.get('format') || 'csv';
    const onlyLow = url.searchParams.get('onlyLow') === '1';
    const exp = buildInventoryExport(scope, onlyLow, format);
    const headers = {
      'Content-Type': exp.contentType,
      'Cache-Control': 'no-store'
    };
    if (exp.filename) {
      headers['Content-Disposition'] = `attachment; filename="${exp.filename}"`;
    }
    res.writeHead(200, headers);
    res.end(exp.body);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/backup') {
    const tmp = path.join(os.tmpdir(), `shop-dl-${process.pid}-${Date.now()}.db`);
    try {
      await backup(db, tmp);
      const buf = fs.readFileSync(tmp);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="shop-backup-${todayStamp()}.db"`,
        'Content-Length': buf.length,
        'Cache-Control': 'no-store'
      });
      res.end(buf);
      return;
    } finally {
      if (fs.existsSync(tmp)) {
        try {
          fs.unlinkSync(tmp);
        } catch {}
      }
    }
  }

  if (req.method === 'POST' && pathname === '/api/backup') {
    const meta = await runBackup(true);
    return sendJson(res, 200, { ok: true, meta: { authRequired: Boolean(AUTH_PIN), ...meta } });
  }

  throw new HttpError(404, 'المسار غير موجود');
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const html = fs.readFileSync(INDEX_PATH, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(html);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  } catch (err) {
    if (err instanceof HttpError) {
      return sendJson(res, err.status, { error: err.message });
    }
    console.error(err);
    return sendJson(res, 500, { error: 'حدث خطأ داخلي في الخادم' });
  }
});

scheduleDailyBackup();

server.listen(PORT, HOST, () => {
  console.log(`Shop Inventory running on http://${HOST}:${PORT}`);
  console.log(`SQLite DB (WAL): ${DB_PATH}`);
  console.log(`Backups dir (keep ${BACKUP_KEEP}): ${BACKUP_DIR}`);
  if (!AUTH_PIN) {
    console.log('Warning: AUTH_PIN is empty — set AUTH_PIN in .env before exposing on the internet.');
  }
});

function shutdown(sig) {
  console.log(`Received ${sig}, closing server and SQLite...`);
  server.close(() => {
    try {
      db.close();
    } catch {}
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
