'use strict';
// Galla POS. One program, two modes:
//   shop  (default) runs on a PC in the restaurant. Everything works without internet.
//   cloud           runs on a web server and collects sales from every branch.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), net = require('net'), os = require('os');
process.removeAllListeners('warning');
const { DatabaseSync } = require('node:sqlite');

const MODE = process.env.MODE || 'shop';
const PORT = +(process.env.PORT || 4000);
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA, { recursive: true });
const db = new DatabaseSync(path.join(DATA, MODE + '.db'));
db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');

// ---------- helpers ----------
const stmts = new Map();
const q = s => { if (!stmts.has(s)) stmts.set(s, db.prepare(s)); return stmts.get(s); };
const all = (s, ...a) => q(s).all(...a), one = (s, ...a) => q(s).get(...a), run = (s, ...a) => q(s).run(...a);
let depth = 0;
function tx(fn) {
  if (depth) return fn();
  db.exec('BEGIN IMMEDIATE'); depth++;
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } finally { depth--; }
}
class Fail extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const need = (ok, msg, code = 400) => { if (!ok) throw new Fail(code, msg); };
const now = () => Date.now(), uuid = () => crypto.randomUUID();
const isUuid = v => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v);
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const int = (v, name, min = 0, max = 1e8) => { const n = Number(v); need(v !== '' && v !== null && Number.isInteger(n) && n >= min && n <= max, `${name} must be a whole number from ${min} to ${max}`); return n; };
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const hashPin = (pin, salt = crypto.randomBytes(16).toString('hex')) => salt + ':' + crypto.scryptSync(pin, salt, 32).toString('hex');
const checkPin = (pin, h) => { const [s, d] = h.split(':'); return crypto.timingSafeEqual(Buffer.from(d, 'hex'), crypto.scryptSync(String(pin), s, 32)); };
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const isDay = v => /^\d{4}-\d\d-\d\d$/.test(v || '');
const csvCell = v => { let s = String(v ?? ''); if (/^[=+\-@\t]/.test(s) && isNaN(s)) s = "'" + s; return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };

function body(req, max = 2e6) {
  return new Promise((ok, no) => {
    let n = 0; const parts = [];
    req.on('data', c => { n += c.length; if (n > max) { no(new Fail(413, 'Too much data')); req.destroy(); } else parts.push(c); });
    req.on('end', () => { try { ok(parts.length ? JSON.parse(Buffer.concat(parts)) : {}); } catch { no(new Fail(400, 'Bad request')); } });
    req.on('error', no);
  });
}
const cookie = (req, k) => ((req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith(k + '=')) || '').slice(k.length + 1);
const send = (res, code, data, h = {}) => { const text = typeof data === 'string'; res.writeHead(code, { 'Content-Type': text ? 'text/plain; charset=utf-8' : 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...h }); res.end(text ? data : JSON.stringify(data)); };
const page = (res, f) => send(res, 200, fs.readFileSync(path.join(__dirname, f), 'utf8'), { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY' });
// Browsers only: refuse changes sent from another website.
function sameSite(req) {
  if (req.method === 'GET') return;
  need(/^application\/json/.test(req.headers['content-type'] || ''), 'Bad request', 415);
  if (req.headers.origin) { let h; try { h = new URL(req.headers.origin).host; } catch {} need(h === req.headers.host, 'Bad origin', 403); }
}
// Slows down PIN and password guessing.
const tries = new Map();
function guard(key, check) {
  const t = tries.get(key) || { n: 0, until: 0 };
  need(t.until < now(), 'Too many wrong tries. Wait one minute.', 429);
  if (check()) { tries.delete(key); return; }
  t.n++; if (t.n >= 5) { t.n = 0; t.until = now() + 60000; } tries.set(key, t);
  throw new Fail(401, 'Wrong PIN or password');
}
const FONT = fs.readFileSync(path.join(__dirname, 'public', 'manrope.woff2'));
function serve(handler) {
  http.createServer(async (req, res) => {
    if (req.url === '/manrope.woff2') { res.writeHead(200, { 'Content-Type': 'font/woff2', 'Cache-Control': 'public, max-age=31536000' }); return res.end(FONT); }
    try { await handler(req, res, new URL(req.url, 'http://x')); }
    catch (e) { if (!e.code || typeof e.code !== 'number') console.error(e); if (!res.headersSent) send(res, typeof e.code === 'number' ? e.code : 500, { error: typeof e.code === 'number' ? e.message : 'Something went wrong on the server' }); else res.end(); }
  }).on('error', e => { console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is busy. Galla POS may already be running.` : e); process.exit(1); })
    .listen(PORT, () => {
      console.log(`\nGalla POS (${MODE}) is running.\n  This PC:       http://localhost:${PORT}`);
      if (MODE === 'shop') for (const l of Object.values(os.networkInterfaces()).flat()) if (l.family === 'IPv4' && !l.internal) console.log(`  Other devices: http://${l.address}:${PORT}`);
    });
}

if (MODE === 'cloud') cloud(); else shop();

// =====================================================================
function shop() {
  db.exec(`
  CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS staff(id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, pin TEXT, active INT NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, staff_id TEXT NOT NULL, expires INT NOT NULL);
  CREATE TABLE IF NOT EXISTS categories(id TEXT PRIMARY KEY, name TEXT NOT NULL, sort INT NOT NULL DEFAULT 0, active INT NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS items(id TEXT PRIMARY KEY, category_id TEXT NOT NULL REFERENCES categories(id), name TEXT NOT NULL, price INT NOT NULL, sizes TEXT NOT NULL DEFAULT '[]', kitchen INT NOT NULL DEFAULT 1, available INT NOT NULL DEFAULT 1, active INT NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS tables(id TEXT PRIMARY KEY, name TEXT NOT NULL, area TEXT NOT NULL, active INT NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS shifts(id TEXT PRIMARY KEY, opened_by TEXT, opened_at INT, opening INT, closed_by TEXT, closed_at INT, expected INT, counted INT, note TEXT, rev INT NOT NULL DEFAULT 1, day TEXT);
  CREATE TABLE IF NOT EXISTS cash_moves(id TEXT PRIMARY KEY, shift_id TEXT NOT NULL, amount INT NOT NULL, reason TEXT, by_name TEXT, at INT);
  CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY, no INT NOT NULL, day TEXT NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL, table_id TEXT, table_name TEXT, customer TEXT, phone TEXT, address TEXT, rider TEXT, note TEXT,
    subtotal INT NOT NULL DEFAULT 0, discount INT NOT NULL DEFAULT 0, tax_rate REAL NOT NULL DEFAULT 0, tax INT NOT NULL DEFAULT 0, delivery_fee INT NOT NULL DEFAULT 0, total INT NOT NULL DEFAULT 0, paid INT NOT NULL DEFAULT 0,
    cancel_reason TEXT, by_name TEXT, created_at INT, updated_at INT, rev INT NOT NULL DEFAULT 0, UNIQUE(day,no));
  CREATE INDEX IF NOT EXISTS orders_open ON orders(status);
  CREATE TABLE IF NOT EXISTS order_items(id INTEGER PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id), item_id TEXT, name TEXT NOT NULL, category TEXT, price INT NOT NULL, qty INT NOT NULL, note TEXT, kitchen INT NOT NULL, batch TEXT NOT NULL, done INT NOT NULL DEFAULT 0);
  CREATE INDEX IF NOT EXISTS oi ON order_items(order_id);
  CREATE TABLE IF NOT EXISTS payments(id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id), method TEXT NOT NULL, amount INT NOT NULL, ref TEXT, by_name TEXT, at INT, day TEXT, shift_id TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS po ON payments(order_id); CREATE INDEX IF NOT EXISTS pd ON payments(day);
  CREATE TABLE IF NOT EXISTS outbox(kind TEXT, id TEXT, rev INT, PRIMARY KEY(kind,id));
  CREATE TABLE IF NOT EXISTS print_jobs(id INTEGER PRIMARY KEY, target TEXT, title TEXT, data BLOB, status TEXT NOT NULL DEFAULT 'waiting', tries INT NOT NULL DEFAULT 0, error TEXT, at INT);
  CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, at INT, who TEXT, action TEXT, detail TEXT);`);

  const addCol = (t, c, def) => { if (!db.prepare(`PRAGMA table_info(${t})`).all().some(x => x.name === c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${def}`); };
  for (const [t, c, d] of [['items', 'image', 'TEXT'], ['items', 'tags', "TEXT NOT NULL DEFAULT '[]'"], ['order_items', 'discount', 'INT NOT NULL DEFAULT 0'], ['orders', 'due_at', 'INT'], ['orders', 'server', 'TEXT'], ['orders', 'guests', 'INT'], ['orders', 'credit', 'INT NOT NULL DEFAULT 0'], ['orders', 'comp', 'INT NOT NULL DEFAULT 0'], ['orders', 'source', 'TEXT'], ['orders', 'rider_id', 'TEXT'], ['tables', 'x', 'REAL'], ['tables', 'y', 'REAL'], ['tables', 'seats', 'INT NOT NULL DEFAULT 4'], ['staff', 'phone', 'TEXT']]) addCol(t, c, d);
  db.exec(`
  CREATE TABLE IF NOT EXISTS holds(id TEXT PRIMARY KEY, label TEXT, data TEXT, by_name TEXT, at INT);
  CREATE TABLE IF NOT EXISTS customers(phone TEXT PRIMARY KEY, name TEXT, address TEXT, at INT);
  CREATE TABLE IF NOT EXISTS reservations(id TEXT PRIMARY KEY, name TEXT, phone TEXT, guests INT, table_id TEXT, at INT, note TEXT, status TEXT NOT NULL DEFAULT 'booked', by_name TEXT);
  CREATE TABLE IF NOT EXISTS staff_moves(id INTEGER PRIMARY KEY, staff_id TEXT NOT NULL, amount INT NOT NULL, reason TEXT, order_id TEXT, by_name TEXT, at INT);
  CREATE TABLE IF NOT EXISTS images(id TEXT PRIMARY KEY, mime TEXT, data BLOB);
  CREATE TABLE IF NOT EXISTS ingredients(id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, unit TEXT NOT NULL, qty REAL NOT NULL DEFAULT 0, low REAL NOT NULL DEFAULT 0, active INT NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS recipes(item_id TEXT, size TEXT NOT NULL DEFAULT '', ingredient_id TEXT, qty REAL NOT NULL, PRIMARY KEY(item_id,size,ingredient_id));
  CREATE TABLE IF NOT EXISTS stock_moves(id INTEGER PRIMARY KEY, ingredient_id TEXT, qty REAL, kind TEXT, note TEXT, line_id INT, by_name TEXT, at INT);
  CREATE INDEX IF NOT EXISTS sm ON stock_moves(line_id); CREATE INDEX IF NOT EXISTS op ON orders(phone);`);

  const defaults = { name: '', address: '', phone: '', footer: 'Thank you for your visit', tax_name: 'Tax', tax_rate: '0', delivery_fee: '0', day_start: '5', cashier_discount: '10', receipt_ip: '', kitchen_ip: '', paper: '42', drawer: '0', cloud_url: '', cloud_key: '', takeaway_min: '30', delivery_min: '45', auto_receipt: '1', qr: '' };
  const cfg = () => ({ ...defaults, ...Object.fromEntries(all('SELECT k,v FROM settings').map(r => [r.k, r.v])) });
  const setCfg = (k, v) => run('INSERT INTO settings VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, String(v));
  // Orders after midnight still belong to the evening before, until day_start.
  const today = (t = now()) => ymd(new Date(t - +cfg().day_start * 3600e3));
  const audit = (me, action, detail) => run('INSERT INTO audit(at,who,action,detail) VALUES(?,?,?,?)', now(), me.name, action, str(detail, 400));

  const ROLES = ['admin', 'manager', 'cashier', 'waiter', 'kitchen', 'rider', 'analyst'];
  const TYPES = ['walkin', 'takeaway', 'delivery', 'dinein'], METHODS = ['cash', 'jazzcash', 'easypaisa', 'raast', 'card', 'other'];
  const FRONT = ['admin', 'manager', 'cashier', 'waiter'], TILL = ['admin', 'manager', 'cashier'], BOSS = ['admin', 'manager'];

  // ----- live updates to every screen -----
  const live = new Set();
  const notify = () => { for (const r of live) r.write('data: x\n\n'); };
  setInterval(() => { for (const r of live) r.write(': hi\n\n'); }, 25000).unref();

  // ----- orders -----
  const order = id => {
    const o = one('SELECT * FROM orders WHERE id=?', id); need(o, 'Order not found', 404);
    o.items = all('SELECT * FROM order_items WHERE order_id=? ORDER BY id', id);
    o.payments = all('SELECT * FROM payments WHERE order_id=? ORDER BY at', id);
    return o;
  };
  function touch(id) {
    const o = order(id), sub = o.items.reduce((s, i) => s + i.price * i.qty - i.discount, 0), disc = Math.min(o.discount, sub);
    const tax = Math.round((sub - disc) * o.tax_rate / 100), rev = o.rev + 1;
    run('UPDATE orders SET subtotal=?,discount=?,tax=?,total=?,paid=?,updated_at=?,rev=? WHERE id=?', sub, disc, tax, sub - disc + tax + o.delivery_fee, o.payments.reduce((s, p) => s + p.amount, 0), now(), rev, id);
    queue('order', id, rev);
  }
  const queue = (kind, id, rev) => run('INSERT INTO outbox VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET rev=excluded.rev', kind, id, rev);
  function addLines(me, orderId, lines, batch) {
    need(Array.isArray(lines) && lines.length && lines.length <= 100, 'Add at least one item');
    for (const l of lines) {
      const it = one('SELECT i.*, c.name category FROM items i JOIN categories c ON c.id=i.category_id WHERE i.id=? AND i.active=1', str(l.id));
      need(it, 'An item is no longer on the menu'); need(it.available, `${it.name} is sold out`);
      const sizes = JSON.parse(it.sizes); let name = it.name, price = it.price;
      if (sizes.length) { const s = sizes.find(s => s.name === l.size); need(s, `Choose a size for ${it.name}`); name += ` (${s.name})`; price = s.price; }
      const qty = int(l.qty, 'Quantity', 1, 999), disc = int(l.discount || 0, 'Item discount', 0, price * qty);
      const line = Number(run('INSERT INTO order_items(order_id,item_id,name,category,price,qty,note,kitchen,batch,discount) VALUES(?,?,?,?,?,?,?,?,?,?)', orderId, it.id, name, it.category, price, qty, str(l.note), it.kitchen, batch, disc).lastInsertRowid);
      for (const r of all('SELECT * FROM recipes WHERE item_id=? AND size=?', it.id, sizes.length ? l.size : '')) stock(me, r.ingredient_id, -r.qty * qty, 'sold', name, line);
    }
    if (lines.some(l => +l.discount)) discountLimit(me, orderId, 0);
  }
  function stock(me, id, qty, kind, note, line = null) { run('UPDATE ingredients SET qty=ROUND(qty+?,4) WHERE id=?', qty, id); run('INSERT INTO stock_moves(ingredient_id,qty,kind,note,line_id,by_name,at) VALUES(?,?,?,?,?,?,?)', id, qty, kind, str(note), line, me.name, now()); }
  // Counts item discounts and the order discount together.
  function discountLimit(me, id, amount) {
    if (BOSS.includes(me.role)) return; need(me.role === 'cashier', 'Ask a cashier or manager for a discount', 403);
    const t = one('SELECT SUM(price*qty) gross, SUM(discount) d FROM order_items WHERE order_id=?', id); need(t.d + amount <= t.gross * +cfg().cashier_discount / 100, `Discounts above ${cfg().cashier_discount}% need a manager login`, 403);
  }
  function createOrder(me, b) {
    need(isUuid(b.id), 'Bad order id');
    if (one('SELECT 1 FROM orders WHERE id=?', b.id)) return order(b.id); // same order sent twice after a dropped connection
    need(TYPES.includes(b.type), 'Choose an order type');
    const c = cfg(); let t = null, due = null, later = false;
    if (b.due_at) { due = int(b.due_at, 'Time', 0, 1e14); need(b.type !== 'dinein', 'Use a reservation for a table'); need(due > now() + 5 * 60e3 && due < now() + 60 * 864e5, 'Choose a time from now up to 60 days ahead'); later = true; }
    else if (b.type === 'takeaway' || b.type === 'delivery') due = now() + +c[b.type + '_min'] * 60e3;
    const day = later ? today(due) : today();
    if (b.type === 'dinein') {
      t = one('SELECT * FROM tables WHERE id=? AND active=1', str(b.table_id)); need(t, 'Choose a table');
      need(!one("SELECT 1 FROM orders WHERE table_id=? AND status NOT IN('completed','cancelled')", t.id), `${t.name} already has an open order. Add the items to that order.`);
    }
    if (b.type === 'delivery') need(str(b.phone) && str(b.address), 'Delivery needs a phone number and an address');
    const no = (one('SELECT MAX(no) n FROM orders WHERE day=?', day).n || 0) + 1, at = now(), batch = uuid();
    run('INSERT INTO orders(id,no,day,type,status,table_id,table_name,customer,phone,address,note,tax_rate,delivery_fee,by_name,created_at,due_at,server,guests,source) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      b.id, no, day, b.type, later ? 'scheduled' : 'placed', t && t.id, t && t.name, str(b.customer), str(b.phone, 30), str(b.address, 300), str(b.note, 300), +c.tax_rate, b.type === 'delivery' ? int(b.delivery_fee ?? c.delivery_fee, 'Delivery charge') : 0, me.name, at, due, str(b.server, 60), b.guests ? int(b.guests, 'Guests', 1, 500) : null, b.source === 'app' ? 'app' : 'pos');
    if (str(b.phone)) run("INSERT INTO customers VALUES(?,?,?,?) ON CONFLICT(phone) DO UPDATE SET name=COALESCE(NULLIF(excluded.name,''),name),address=COALESCE(NULLIF(excluded.address,''),address),at=excluded.at", str(b.phone, 30), str(b.customer), str(b.address, 300), at);
    if (isUuid(b.reservation_id)) run("UPDATE reservations SET status='seated' WHERE id=?", b.reservation_id);
    addLines(me, b.id, b.items, batch); touch(b.id);
    if (+b.discount) discount(me, b.id, b.discount);
    if (later) return order(b.id);
    if (!order(b.id).items.some(i => i.kitchen)) { run("UPDATE orders SET status='ready' WHERE id=?", b.id); touch(b.id); }
    printKitchen(b.id, batch);
    return order(b.id);
  }
  function discount(me, id, amount) {
    const o = order(id); amount = int(amount, 'Discount', 0, o.subtotal); need(!['completed', 'cancelled'].includes(o.status), 'This order is closed');
    if (amount) discountLimit(me, id, amount);
    run('UPDATE orders SET discount=?,comp=0 WHERE id=?', amount, id); touch(id);
    need(order(id).total >= o.paid, 'The customer has already paid more than that total');
    audit(me, 'discount', `#${o.no} ${o.day}: Rs ${amount}`);
  }
  // A future order goes to the kitchen when its preparation time starts.
  function release(id) { const o = order(id); run('UPDATE orders SET status=? WHERE id=?', o.items.some(i => i.kitchen) ? 'placed' : 'ready', id); touch(id); printKitchen(id); return order(id); }
  setInterval(() => { try { const c = cfg(); let n = 0; for (const o of all("SELECT id,type,due_at FROM orders WHERE status='scheduled'")) if (o.due_at - +(c[o.type + '_min'] || c.takeaway_min) * 60e3 <= now()) { tx(() => release(o.id)); n++; } if (n) notify(); } catch (e) { console.error(e); } }, +(process.env.RELEASE_MS || 15000));
  const drawerMove = (me, amount, reason) => { const s = openShift(); need(s, 'Open the cash shift first', 409); run('INSERT INTO cash_moves VALUES(?,?,?,?,?,?)', uuid(), s.id, amount, reason, me.name, now()); };
  const staffMove = (me, id, amount, reason, orderId = null) => run('INSERT INTO staff_moves(staff_id,amount,reason,order_id,by_name,at) VALUES(?,?,?,?,?,?)', id, amount, reason, orderId, me.name, now());
  function comp(me, id, reason) {
    const o = order(id); need(!['completed', 'cancelled'].includes(o.status), 'This order is closed'); need(!o.paid, 'Money was already taken for this order'); reason = str(reason); need(reason, 'Write a reason');
    run('UPDATE orders SET discount=?,delivery_fee=0,comp=1 WHERE id=?', o.subtotal, id); touch(id); audit(me, 'complimentary', `#${o.no} ${o.day}: Rs ${o.total}. ${reason}`); return order(id);
  }
  function voidLine(me, id, b) {
    const o = order(id), l = o.items.find(i => i.id === +b.line); need(l, 'Item not found'); need(!['completed', 'cancelled'].includes(o.status), 'This order is closed'); need(o.items.length > 1, 'This is the only item. Cancel the order instead.'); need(str(b.reason), 'Write a reason');
    giveBack(me, o, [l]); run('DELETE FROM order_items WHERE id=?', l.id); if (o.comp) run('UPDATE orders SET discount=discount-? WHERE id=?', l.price * l.qty - l.discount, id); touch(id); need(order(id).total >= o.paid, 'The customer has already paid more than the new total');
    if (l.kitchen && o.status !== 'scheduled') addJob('kitchen', `Void #${o.no}`, Buffer.from(`\x1b@${C}${BIG}VOID #${o.no}${NORM}\n${L}${wrap(`${l.qty} x ${l.name}`, W()).join('\n')}\n${wrap(b.reason, W()).join('\n')}${CUT}`, 'latin1'));
    audit(me, 'remove item', `#${o.no} ${o.day}: ${l.qty} x ${l.name}. ${str(b.reason)}`); return order(id);
  }
  // Ingredients return to stock only when cooking has not started.
  function giveBack(me, o, lines) { if (!['placed', 'scheduled'].includes(o.status)) return; for (const l of lines) if (!l.done) for (const m of all('SELECT * FROM stock_moves WHERE line_id=?', l.id)) stock(me, m.ingredient_id, -m.qty, 'returned', l.name); }
  const openShift = () => one('SELECT * FROM shifts WHERE closed_at IS NULL');
  function pay(me, id, b) {
    const o = order(id); need(o.status !== 'cancelled', 'This order is cancelled');
    need(isUuid(b.id), 'Bad payment id'); if (one('SELECT 1 FROM payments WHERE id=?', b.id)) return o;
    need(METHODS.includes(b.method), 'Choose a payment method');
    const due = o.total - o.paid; need(due > 0, 'This order is already paid');
    const s = openShift(); need(s, 'Open the cash shift first', 409);
    run('INSERT INTO payments VALUES(?,?,?,?,?,?,?,?,?)', b.id, id, b.method, int(b.amount, 'Amount', 1, due), str(b.ref, 60), me.name, now(), today(), s.id); touch(id);
    if (b.with_rider) { need(b.method === 'cash' && o.rider_id, 'Choose a rider for this delivery first'); drawerMove(me, -b.amount, `Cash with ${o.rider}, order #${o.no}`); staffMove(me, o.rider_id, +b.amount, `Order #${o.no}`, id); }
    if (cfg().auto_receipt === '1' && +b.amount === due) printReceipt(id);
    if (b.method === 'cash' && !b.with_rider && cfg().drawer === '1') addJob('receipt', 'Cash drawer', Buffer.from('\x1bp\x00\x19\xfa', 'latin1'));
    return order(id);
  }
  function setStatus(me, id, status) {
    const o = order(id); need(!['completed', 'cancelled'].includes(o.status), 'This order is closed');
    need(['placed', 'preparing', 'ready', 'completed'].includes(status), 'Bad status');
    if (o.status === 'scheduled') { need(status === 'placed', 'Send this future order to the kitchen first'); return release(id); }
    if (status === 'completed') { need(me.role !== 'kitchen', 'Not allowed', 403); need(o.paid >= o.total || o.credit, 'Take the payment, or make it a credit bill, before completing this order'); }
    if (status === 'ready') run('UPDATE order_items SET done=1 WHERE order_id=?', id);
    run('UPDATE orders SET status=? WHERE id=?', status, id); touch(id); return order(id);
  }
  function cancel(me, id, reason) {
    const o = order(id); need(o.status !== 'cancelled', 'Already cancelled'); reason = str(reason); need(reason, 'Write a reason');
    const sums = {}; for (const p of o.payments) sums[p.method] = (sums[p.method] || 0) + p.amount;
    if (o.paid > 0) { const s = openShift(); need(s, 'Open the cash shift first, because money must be refunded', 409); for (const [m, a] of Object.entries(sums)) if (a > 0) run('INSERT INTO payments VALUES(?,?,?,?,?,?,?,?,?)', uuid(), id, m, -a, 'Refund: ' + reason, me.name, now(), today(), s.id); }
    const held = one('SELECT staff_id, SUM(amount) a FROM staff_moves WHERE order_id=? GROUP BY staff_id', id); if (held && held.a > 0) { staffMove(me, held.staff_id, -held.a, `Order #${o.no} cancelled`, id); drawerMove(me, held.a, `Order #${o.no} cancelled, rider cash reversed`); }
    giveBack(me, o, o.items);
    run("UPDATE orders SET status='cancelled',cancel_reason=? WHERE id=?", reason, id); touch(id);
    audit(me, 'cancel', `#${o.no} ${o.day}: Rs ${o.total}, refunded Rs ${o.paid}. ${reason}`); return order(id);
  }

  // ----- shifts -----
  function shiftView(s) {
    if (!s) return null;
    const pays = all('SELECT method, SUM(amount) amount FROM payments WHERE shift_id=? GROUP BY method', s.id), moves = all('SELECT * FROM cash_moves WHERE shift_id=? ORDER BY at', s.id);
    const cash = (pays.find(p => p.method === 'cash') || {}).amount || 0;
    return { ...s, payments: pays, moves, expected: s.closed_at ? s.expected : s.opening + cash + moves.reduce((a, m) => a + m.amount, 0) };
  }

  // ----- printing (ESC/POS network printers, port 9100) -----
  const W = () => +cfg().paper || 42;
  const ascii = s => String(s ?? '').replace(/[^\x20-\x7e]/g, '?');
  const wrap = (s, w) => { const out = []; let l = ''; for (let x of ascii(s).split(' ')) { while (x.length > w) { if (l) { out.push(l); l = ''; } out.push(x.slice(0, w)); x = x.slice(w); } if ((l + ' ' + x).trim().length > w) { out.push(l); l = x; } else l = (l + ' ' + x).trim(); } if (l) out.push(l); return out; };
  const lr = (a, b, w) => { a = ascii(a); b = ascii(b); const ls = wrap(a, w - b.length - 1); if (!ls.length) ls.push(''); return ls.map((l, i) => i ? l : l.padEnd(w - b.length) + b).join('\n'); };
  const C = '\x1ba\x01', L = '\x1ba\x00', BIG = '\x1d!\x11', NORM = '\x1d!\x00', B1 = '\x1bE\x01', B0 = '\x1bE\x00', CUT = '\n\n\n\x1dVB\x00';
  const label = { walkin: 'Walk-in', takeaway: 'Takeaway', delivery: 'Delivery', dinein: 'Dine-in', cash: 'Cash', jazzcash: 'JazzCash', easypaisa: 'Easypaisa', raast: 'Raast', card: 'Card', other: 'Other' };
  const clock = t => { const d = new Date(t); return `${ymd(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  function addJob(target, title, data) { if (cfg()[target + '_ip']) run('INSERT INTO print_jobs(target,title,data,at) VALUES(?,?,?,?)', target, title, data, now()); }
  function printKitchen(id, batch) {
    const o = order(id), items = o.items.filter(i => i.kitchen && (!batch || i.batch === batch)); if (!items.length) return;
    const w = W(), added = batch && o.items.some(i => i.batch !== batch);
    let t = `\x1b@${C}${BIG}#${o.no}${NORM}\n${B1}${label[o.type]}${o.table_name ? ' - ' + ascii(o.table_name) : ''}${added ? ' - ADDED ITEMS' : ''}${B0}\n${clock(now())}\n${o.due_at ? 'Needed by ' + clock(o.due_at) + '\n' : ''}${o.server ? 'Order taker: ' + ascii(o.server) + '\n' : ''}${L}${'-'.repeat(w)}\n`;
    for (const i of items) { t += `${B1}${wrap(`${i.qty} x ${i.name}`, w).join('\n')}${B0}\n`; if (i.note) t += wrap('  > ' + i.note, w).join('\n') + '\n'; }
    if (o.note) t += '-'.repeat(w) + '\n' + wrap('NOTE: ' + o.note, w).join('\n') + '\n';
    addJob('kitchen', `Kitchen #${o.no}`, Buffer.from(t + CUT, 'latin1'));
  }
  function printReceipt(id) {
    const o = order(id), c = cfg(), w = W(), line = '-'.repeat(w) + '\n';
    let t = `\x1b@${C}${B1}${wrap(c.name, w).join('\n')}${B0}\n`;
    for (const x of [c.address, c.phone]) if (x) t += wrap(x, w).join('\n') + '\n';
    t += `${L}${line}${lr(`Order #${o.no}  ${label[o.type]}`, clock(o.created_at), w)}\n`;
    if (o.table_name) t += `Table: ${ascii(o.table_name)}\n`; if (o.customer) t += wrap('Customer: ' + o.customer, w).join('\n') + '\n'; if (o.phone) t += `Phone: ${ascii(o.phone)}\n`; if (o.address) t += wrap('Address: ' + o.address, w).join('\n') + '\n';
    t += line; for (const i of o.items) { t += lr(`${i.qty} x ${i.name}`, i.price * i.qty, w) + '\n'; if (i.discount) t += lr('  Item discount', -i.discount, w) + '\n'; }
    t += line + lr('Subtotal', o.subtotal, w) + '\n'; if (o.discount) t += lr(o.comp ? 'Complimentary' : 'Discount', -o.discount, w) + '\n'; if (o.tax) t += lr(`${c.tax_name} ${o.tax_rate}%`, o.tax, w) + '\n'; if (o.delivery_fee) t += lr('Delivery', o.delivery_fee, w) + '\n';
    t += B1 + lr('TOTAL Rs', o.total, w) + B0 + '\n'; for (const p of o.payments) t += lr(p.amount < 0 ? `Refund ${label[p.method]}` : label[p.method], p.amount, w) + '\n';
    if (o.status !== 'cancelled' && o.total > o.paid) t += B1 + lr(o.credit ? 'CREDIT BILL Rs' : 'UNPAID Rs', o.total - o.paid, w) + B0 + '\n'; if (o.status === 'cancelled') t += `${C}${B1}*** CANCELLED ***${B0}${L}\n`;
    if (c.footer) t += `${line}${C}${wrap(c.footer, w).join('\n')}\n`;
    addJob('receipt', `Receipt #${o.no}`, Buffer.from(t + CUT, 'latin1'));
  }
  const sendTo = (ip, data) => new Promise((ok, no) => { const [h, p] = ip.split(':'); const s = net.connect({ host: h, port: +(p || 9100) }); s.setTimeout(4000, () => s.destroy(new Error('Printer did not answer'))); s.on('error', no); s.on('connect', () => s.end(data)); s.on('close', bad => bad || ok()); });
  const reach = ip => new Promise(ok => { const [h, p] = ip.split(':'), s = net.connect({ host: h, port: +(p || 9100) }); const end = v => { s.destroy(); ok(v); }; s.setTimeout(2000, () => end(false)); s.on('error', () => end(false)); s.on('connect', () => end(true)); });
  let printing = false;
  setInterval(async () => {
    if (printing) return; printing = true;
    try {
      const down = new Set();
      for (const j of all("SELECT * FROM print_jobs WHERE status='waiting' ORDER BY id LIMIT 20")) {
        const ip = cfg()[j.target + '_ip']; if (!ip || down.has(ip)) continue;
        try { await sendTo(ip, Buffer.from(j.data)); run("UPDATE print_jobs SET status='done',data=NULL,error=NULL WHERE id=?", j.id); if (j.tries) notify(); }
        catch (e) { down.add(ip); run('UPDATE print_jobs SET tries=tries+1,error=? WHERE id=?', str(e.message), j.id); if (!j.tries) notify(); }
      }
    } catch (e) { console.error(e); } finally { printing = false; }
  }, 2000);

  // ----- online sync: every change waits in the outbox until the cloud confirms it -----
  const sync = { online: null, error: '', last: 0 }; let syncing = false;
  async function syncNow() {
    const c = cfg(); if (syncing || !c.cloud_url || !c.cloud_key) return; syncing = true; const was = sync.online;
    try {
      for (;;) {
        const rows = all('SELECT * FROM outbox LIMIT 50');
        const items = rows.map(r => { const d = r.kind === 'order' ? order(r.id) : shiftView(one('SELECT * FROM shifts WHERE id=?', r.id)); if (r.kind === 'order') for (const k of ['customer', 'phone', 'address', 'note']) delete d[k]; return { kind: r.kind, id: r.id, rev: d.rev, day: d.day, data: d }; }); // customer details stay in the restaurant
        if (!rows.length && sync.online && now() - sync.last < 600e3) break; // nothing new: check in every 10 minutes
        const res = await fetch(c.cloud_url.replace(/\/+$/, '') + '/api/sync', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + c.cloud_key }, body: JSON.stringify({ items }), signal: AbortSignal.timeout(15000) });
        if (!res.ok) throw new Error(res.status === 401 ? 'The branch key is wrong' : 'Online server error ' + res.status);
        tx(() => { for (const i of items) run('DELETE FROM outbox WHERE kind=? AND id=? AND rev<=?', i.kind, i.id, i.rev); });
        sync.online = true; sync.error = ''; sync.last = now(); if (rows.length < 50) break;
      }
    } catch (e) { sync.online = false; sync.error = e.name === 'TypeError' || e.name === 'TimeoutError' ? 'No internet connection' : e.message; }
    finally { syncing = false; if (was !== sync.online) notify(); }
  }
  setInterval(syncNow, +(process.env.SYNC_MS || 10000));
  const status = () => { const c = cfg(); return { linked: !!(c.cloud_url && c.cloud_key), ...sync, waiting: one('SELECT COUNT(*) n FROM outbox').n, prints: one("SELECT COUNT(*) n FROM print_jobs WHERE status='waiting' AND tries>0").n }; };

  // ----- daily backup, last 14 kept -----
  function backup() {
    const dir = path.join(DATA, 'backups'); fs.mkdirSync(dir, { recursive: true }); const f = path.join(dir, `shop-${ymd(new Date())}.db`);
    if (!fs.existsSync(f)) { const tmp = f + '.tmp'; fs.rmSync(tmp, { force: true }); db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`); fs.renameSync(tmp, f); }
    fs.readdirSync(dir).filter(x => /^shop-.*\.db$/.test(x)).sort().slice(0, -14).forEach(x => fs.rmSync(path.join(dir, x)));
    run("DELETE FROM print_jobs WHERE status!='waiting' AND at<?", now() - 7 * 864e5); run('DELETE FROM sessions WHERE expires<?', now());
  }
  const safeBackup = () => { try { backup(); } catch (e) { console.error('Backup failed:', e.message); } };
  safeBackup(); setInterval(safeBackup, 3600e3).unref();

  // ----- reports -----
  function report(from, to) {
    need(isDay(from) && isDay(to) && from <= to, 'Choose valid dates');
    const ok = "status NOT IN('cancelled','scheduled') AND day BETWEEN ? AND ?";
    return {
      from, to, sum: one(`SELECT COUNT(*) orders, COALESCE(SUM(total),0) sales, COALESCE(SUM(discount),0) discount, COALESCE(SUM(tax),0) tax, COALESCE(SUM(delivery_fee),0) delivery, COALESCE(SUM(total-paid),0) unpaid FROM orders WHERE ${ok}`, from, to),
      cancelled: one("SELECT COUNT(*) n, COALESCE(SUM(total),0) total FROM orders WHERE status='cancelled' AND day BETWEEN ? AND ?", from, to),
      methods: all('SELECT method, SUM(amount) amount FROM payments WHERE day BETWEEN ? AND ? GROUP BY method ORDER BY 2 DESC', from, to),
      types: all(`SELECT type, COUNT(*) n, SUM(total) total FROM orders WHERE ${ok} GROUP BY type ORDER BY 3 DESC`, from, to),
      days: all(`SELECT day, COUNT(*) n, SUM(total) total FROM orders WHERE ${ok} GROUP BY day ORDER BY day`, from, to),
      items: all("SELECT i.name, SUM(i.qty) qty, SUM(i.qty*i.price-i.discount) total FROM order_items i JOIN orders o ON o.id=i.order_id WHERE o.status NOT IN('cancelled','scheduled') AND o.day BETWEEN ? AND ? GROUP BY i.name ORDER BY 3 DESC LIMIT 100", from, to),
      people: all(`SELECT COALESCE(NULLIF(server,''),by_name) name, COUNT(*) n, SUM(total) total FROM orders WHERE ${ok} GROUP BY 1 ORDER BY 3 DESC`, from, to),
      riders: all(`SELECT rider name, COUNT(*) n, SUM(total) total FROM orders WHERE ${ok} AND rider!='' GROUP BY rider ORDER BY 2 DESC`, from, to),
      hours: all(`SELECT CAST(strftime('%H',created_at/1000,'unixepoch','localtime') AS INT) h, COUNT(*) n, SUM(total) total FROM orders WHERE ${ok} GROUP BY h ORDER BY h`, from, to),
      comp: one(`SELECT COUNT(*) n, COALESCE(SUM(discount),0) total FROM orders WHERE comp=1 AND ${ok}`, from, to),
      itemDiscount: one("SELECT COALESCE(SUM(i.discount),0) d FROM order_items i JOIN orders o ON o.id=i.order_id WHERE o.status NOT IN('cancelled','scheduled') AND o.day BETWEEN ? AND ?", from, to).d,
      shifts: all('SELECT * FROM shifts WHERE day BETWEEN ? AND ? ORDER BY opened_at DESC', from, to).map(shiftView),
      audit: all('SELECT * FROM audit WHERE at>=? AND at<? ORDER BY id DESC LIMIT 200', new Date(from + 'T00:00').getTime(), new Date(to + 'T00:00').getTime() + 2 * 864e5)
    };
  }

  function saveItem(b) {
    need(str(b.name), 'Write a name'); need(one('SELECT 1 FROM categories WHERE id=?', str(b.category_id)), 'Choose a category');
    const sizes = (b.sizes || []).slice(0, 10).map(s => ({ name: str(s.name, 30), price: int(s.price, 'Size price') })); need(sizes.every(s => s.name) && new Set(sizes.map(s => s.name)).size === sizes.length, 'Every size needs its own name');
    const old = one('SELECT * FROM items WHERE id=?', str(b.id)), id = old ? old.id : uuid(), tags = (b.tags || []).map(t => str(t, 20)).filter(Boolean).slice(0, 8), image = str(b.image, 40); if (image) need(one('SELECT 1 FROM images WHERE id=?', image), 'Picture not found');
    run('INSERT INTO items(id,category_id,name,price,sizes,kitchen,available,active,image,tags) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET category_id=excluded.category_id,name=excluded.name,price=excluded.price,sizes=excluded.sizes,kitchen=excluded.kitchen,available=excluded.available,active=excluded.active,image=excluded.image,tags=excluded.tags',
      id, str(b.category_id), str(b.name, 80), sizes.length ? sizes[0].price : int(b.price, 'Price'), JSON.stringify(sizes), b.kitchen ? 1 : 0, b.available === false ? 0 : 1, b.active === false ? 0 : 1, image || null, JSON.stringify(tags));
  }
  // Categories, 16 tables and default times as shown in the restaurant's photos. Prices come from the owner.
  function photoSetup() {
    const known = { Extras: [['Glass', 5]], Sauces: [['Atomic Sauce', 70]] };
    ['Pizza', 'Burgers', 'Hot Shots', 'Nuggets', 'Wraps', 'Pasta and Cheese', 'Paratha', 'Fries', 'Beverages', 'Extras', 'Sauces', 'Add ons'].forEach((c, n) => { const id = uuid(); run('INSERT INTO categories(id,name,sort) VALUES(?,?,?)', id, c, n); for (const [name, price] of known[c] || []) saveItem({ category_id: id, name, price, kitchen: false }); });
    for (let i = 1; i <= 16; i++) run('INSERT INTO tables(id,name,area) VALUES(?,?,?)', uuid(), 'Table ' + i, i < 9 ? 'Basement' : '2nd floor');
    setCfg('delivery_fee', 50);
  }
  function importMenu(text) {
    let n = 0; const got = new Map();
    for (const [k, raw] of String(text || '').split(/\r?\n/).entries()) {
      if (!raw.trim()) continue; const c = raw.split(raw.includes('\t') ? '\t' : ',').map(x => x.trim().replace(/^"|"$/g, '')); if (k === 0 && /category/i.test(c[0])) continue;
      const [cat, name] = c, size = c.length > 3 ? c[2] : '', price = c[c.length > 3 ? 3 : 2]; need(cat && name && /^\d+$/.test(price || ''), `Line ${k + 1} is not right: ${raw.slice(0, 60)}`);
      const key = (cat + '|' + name).toLowerCase(); if (!got.has(key)) got.set(key, { cat, name, sizes: [], price: +price }); if (size) got.get(key).sizes.push({ name: size, price: +price });
    }
    need(got.size, 'Nothing to import');
    for (const g of got.values()) {
      let c = one('SELECT id FROM categories WHERE active=1 AND lower(name)=lower(?)', g.cat); if (!c) { c = { id: uuid() }; run('INSERT INTO categories(id,name,sort) VALUES(?,?,?)', c.id, str(g.cat, 60), one('SELECT COALESCE(MAX(sort),0)+1 n FROM categories').n); }
      const old = one('SELECT * FROM items WHERE active=1 AND category_id=? AND lower(name)=lower(?)', c.id, g.name); saveItem({ ...(old || { kitchen: !/bever|drink|sauce|extra/i.test(g.cat) }), id: old && old.id, tags: old ? JSON.parse(old.tags) : [], available: !old || !!old.available, active: true, category_id: c.id, name: g.name, price: g.price, sizes: g.sizes }); n++;
    }
    return { items: n };
  }
  function sample() {
    const menu = { Burgers: [['Zinger Burger', 450], ['Chicken Burger', 350], ['Beef Burger', 520], ['Double Decker', 690]], Pizza: [['Chicken Tikka Pizza', 0, [['Small', 650], ['Medium', 1150], ['Large', 1650]]], ['Fajita Pizza', 0, [['Small', 650], ['Medium', 1150], ['Large', 1650]]], ['Cheese Pizza', 0, [['Small', 550], ['Medium', 990], ['Large', 1450]]]], 'Wraps and Paratha': [['Chicken Wrap', 380], ['Zinger Paratha', 400], ['Malai Boti Paratha', 420]], Sides: [['Plain Fries', 200], ['Loaded Fries', 450], ['Nuggets 6 pcs', 350], ['Hot Shots', 380]], Drinks: [['Soft Drink 345 ml', 100, null, 1], ['Soft Drink 1.5 L', 220, null, 1], ['Mineral Water', 80, null, 1]], Extras: [['Garlic Mayo', 70, null, 1], ['Cheese Slice', 80]] };
    let n = 0; for (const [c, its] of Object.entries(menu)) { const id = uuid(); run('INSERT INTO categories(id,name,sort) VALUES(?,?,?)', id, c, n++); for (const [name, price, sizes, noKitchen] of its) saveItem({ category_id: id, name, price, sizes: (sizes || []).map(([name, price]) => ({ name, price })), kitchen: !noKitchen }); }
    for (let i = 1; i <= 8; i++) run('INSERT INTO tables(id,name,area) VALUES(?,?,?)', uuid(), 'Table ' + i, i < 5 ? 'Ground floor' : 'Basement');
  }

  const login = (res, s) => { const t = crypto.randomBytes(32).toString('hex'); run('INSERT INTO sessions VALUES(?,?,?)', sha(t), s.id, now() + 16 * 3600e3); res.setHeader('Set-Cookie', `pos=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=57600`); };
  const isLocal = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  const validPin = p => /^\d{4,8}$/.test(String(p || ''));

  serve(async (req, res, url) => {
    const p = url.pathname, m = req.method;
    if (m === 'GET' && p === '/') return page(res, 'public/pos.html');
    if (!p.startsWith('/api/')) return send(res, 404, 'Not found');
    sameSite(req);
    const b = m === 'POST' ? await body(req) : {}, fresh = !one('SELECT 1 FROM staff');
    const token = cookie(req, 'pos');
    const me = token && one('SELECT s.id,s.name,s.role FROM sessions x JOIN staff s ON s.id=x.staff_id WHERE x.token=? AND x.expires>? AND s.active=1', sha(token), now());

    if (p === '/api/boot') {
      const c = cfg(), base = { setup: fresh, name: c.name };
      if (!me) return send(res, 200, { ...base, staff: all("SELECT id,name,role FROM staff WHERE active=1 AND role!='rider' ORDER BY name") });
      if (me.role !== 'admin') delete c.cloud_key; else c.cloud_key = c.cloud_key ? '********' : '';
      return send(res, 200, { ...base, me, cfg: c, day: today(), status: status(), shift: TILL.includes(me.role) ? !!openShift() : null,
        categories: all('SELECT * FROM categories WHERE active=1 ORDER BY sort,name'), items: all('SELECT * FROM items WHERE active=1 ORDER BY rowid').map(i => ({ ...i, sizes: JSON.parse(i.sizes), tags: JSON.parse(i.tags) })), tables: all('SELECT * FROM tables WHERE active=1 ORDER BY area,rowid'), team: all('SELECT id,name,role FROM staff WHERE active=1 ORDER BY name'), holds: one('SELECT COUNT(*) n FROM holds').n, low: one('SELECT COUNT(*) n FROM ingredients WHERE active=1 AND qty<=low').n });
    }
    if (p === '/api/setup' && m === 'POST') {
      need(fresh, 'Already set up', 403); need(isLocal(req), 'Do the first setup on the main PC', 403);
      need(str(b.restaurant) && str(b.name), 'Fill in both names'); need(validPin(b.pin), 'The PIN must be 4 to 8 digits');
      const s = { id: uuid() }; tx(() => { run('INSERT INTO staff(id,name,role,pin) VALUES(?,?,?,?)', s.id, str(b.name, 60), 'admin', hashPin(String(b.pin))); setCfg('name', str(b.restaurant, 80)); if (b.sample === 'photos') photoSetup(); else if (b.sample === 'demo') sample(); }); login(res, s); return send(res, 200, {});
    }
    if (p === '/api/login' && m === 'POST') {
      const s = one("SELECT * FROM staff WHERE id=? AND active=1 AND role!='rider'", str(b.id)); need(s && s.pin, 'Choose your name', 401);
      guard('pin' + s.id, () => checkPin(b.pin, s.pin)); login(res, s); return send(res, 200, {});
    }
    need(me, 'Please log in', 401);
    const allow = roles => need(roles.includes(me.role), 'Your login does not allow this', 403);
    const change = fn => { const r = tx(fn); notify(); return send(res, 200, r ?? {}); };
    if (p === '/api/logout') { run('DELETE FROM sessions WHERE token=?', sha(token)); return send(res, 200, {}); }
    if (p === '/api/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' }); res.write('data: x\n\n'); live.add(res); req.on('close', () => live.delete(res)); return; }

    if (p === '/api/orders' && m === 'GET') {
      const v = url.searchParams.get('view'); if (v === 'future') return send(res, 200, all("SELECT * FROM orders WHERE status='scheduled' ORDER BY due_at")); if (v === 'credit') return send(res, 200, all("SELECT * FROM orders WHERE credit=1 AND status!='cancelled' AND paid<total ORDER BY created_at"));
      const rows = url.searchParams.get('open') ? all("SELECT * FROM orders WHERE status NOT IN('completed','cancelled') ORDER BY created_at") : all("SELECT * FROM orders WHERE day=? OR status NOT IN('completed','cancelled','scheduled') ORDER BY created_at DESC", isDay(url.searchParams.get('day')) ? url.searchParams.get('day') : today());
      if (url.searchParams.get('open')) for (const o of rows) o.items = all('SELECT * FROM order_items WHERE order_id=? ORDER BY id', o.id);
      return send(res, 200, rows);
    }
    if (p === '/api/orders' && m === 'POST') { allow(FRONT); return change(() => createOrder(me, b)); }
    const om = p.match(/^\/api\/orders\/([0-9a-f-]{36})(?:\/(\w+))?$/i);
    if (om) {
      const [, id, act] = om; if (m === 'GET') return send(res, 200, order(id));
      if (act === 'items') { allow(FRONT); return change(() => {
        const o = order(id); need(!['completed', 'cancelled'].includes(o.status), 'This order is closed'); need(isUuid(b.batch), 'Bad batch');
        if (o.items.some(i => i.batch === b.batch)) return o; addLines(me, id, b.items, b.batch); if (o.status === 'scheduled') { touch(id); return order(id); }
        if (order(id).items.some(i => i.batch === b.batch && i.kitchen)) run("UPDATE orders SET status='placed' WHERE id=?", id); touch(id); printKitchen(id, b.batch); return order(id); }); }
      if (act === 'pay') { allow(TILL); return change(() => pay(me, id, b)); }
      if (act === 'status') { allow([...FRONT, 'kitchen']); return change(() => setStatus(me, id, b.status)); }
      if (act === 'cancel') { allow(BOSS); return change(() => cancel(me, id, b.reason)); }
      if (act === 'discount') { allow(TILL); return change(() => { discount(me, id, b.amount); return order(id); }); }
      if (act === 'rider') { allow(TILL); return change(() => { const o = order(id); need(o.type === 'delivery' && !['completed', 'cancelled'].includes(o.status), 'Only open deliveries need a rider'); const r = one("SELECT * FROM staff WHERE id=? AND role='rider' AND active=1", str(b.rider)); need(r, 'Choose a rider'); need(!one('SELECT 1 FROM staff_moves WHERE order_id=?', id), 'The rider has already collected the cash'); run('UPDATE orders SET rider=?,rider_id=? WHERE id=?', r.name, r.id, id); touch(id); return order(id); }); }
      if (act === 'comp') { allow(BOSS); return change(() => comp(me, id, b.reason)); }
      if (act === 'void') { allow(BOSS); return change(() => voidLine(me, id, b)); }
      if (act === 'credit') { allow(TILL); return change(() => { const o = order(id); need(o.status !== 'cancelled' && o.total > o.paid, 'Nothing is due on this order'); need(str(b.customer) && str(b.phone), 'A credit bill needs a name and phone number'); run('UPDATE orders SET credit=1,customer=?,phone=? WHERE id=?', str(b.customer), str(b.phone, 30), id); run('INSERT INTO customers VALUES(?,?,?,?) ON CONFLICT(phone) DO UPDATE SET name=excluded.name,at=excluded.at', str(b.phone, 30), str(b.customer), '', now()); touch(id); audit(me, 'credit bill', `#${o.no} ${o.day}: ${str(b.customer)}, Rs ${o.total - o.paid}`); return order(id); }); }
      if (act === 'server') { allow(FRONT); return change(() => { run('UPDATE orders SET server=? WHERE id=?', str(b.server, 60), id); touch(id); return order(id); }); }
      if (act === 'table') { allow(FRONT); return change(() => { const o = order(id), t = one('SELECT * FROM tables WHERE id=? AND active=1', str(b.table_id)); need(t && o.type === 'dinein' && !['completed', 'cancelled'].includes(o.status), 'Choose a table'); need(!one("SELECT 1 FROM orders WHERE table_id=? AND id!=? AND status NOT IN('completed','cancelled')", t.id, id), `${t.name} is busy`); run('UPDATE orders SET table_id=?,table_name=? WHERE id=?', t.id, t.name, id); touch(id); return order(id); }); }
      if (act === 'print') { allow(FRONT); need(cfg()[(b.what === 'kitchen' ? 'kitchen' : 'receipt') + '_ip'], 'No network printer is set', 409); return change(() => { b.what === 'kitchen' ? printKitchen(id) : printReceipt(id); }); }
    }
    if (p === '/api/shift' && m === 'GET') { allow(TILL); return send(res, 200, { shift: shiftView(openShift()) }); }
    if (p === '/api/shift/open' && m === 'POST') { allow(TILL); return change(() => { need(!openShift(), 'A shift is already open'); const id = uuid(); run('INSERT INTO shifts(id,opened_by,opened_at,opening,day) VALUES(?,?,?,?,?)', id, me.name, now(), int(b.opening, 'Opening cash'), today()); queue('shift', id, 1); }); }
    if (p === '/api/shift/cash' && m === 'POST') { allow(TILL); return change(() => { const s = openShift(); need(s, 'Open the cash shift first', 409); need(str(b.reason), 'Write a reason'); const a = int(b.amount, 'Amount', 1); run('INSERT INTO cash_moves VALUES(?,?,?,?,?,?)', uuid(), s.id, b.dir === 'in' ? a : -a, str(b.reason), me.name, now()); audit(me, 'cash ' + (b.dir === 'in' ? 'in' : 'out'), `Rs ${a}. ${str(b.reason)}`); }); }
    if (p === '/api/shift/close' && m === 'POST') { allow(TILL); return change(() => { const s = shiftView(openShift()); need(s, 'No shift is open'); const counted = int(b.counted, 'Counted cash'); run('UPDATE shifts SET closed_by=?,closed_at=?,expected=?,counted=?,note=?,rev=rev+1 WHERE id=?', me.name, now(), s.expected, counted, str(b.note, 300), s.id); queue('shift', s.id, s.rev + 1); audit(me, 'close shift', `Expected Rs ${s.expected}, counted Rs ${counted}`); return shiftView(one('SELECT * FROM shifts WHERE id=?', s.id)); }); }

    if (p === '/api/riders' && m === 'GET') { allow(TILL); return send(res, 200, all("SELECT s.id,s.name,s.role,s.phone,COALESCE((SELECT SUM(amount) FROM staff_moves WHERE staff_id=s.id),0) balance FROM staff s WHERE s.active=1 AND s.role IN('rider','waiter') OR s.id IN(SELECT staff_id FROM staff_moves GROUP BY staff_id HAVING SUM(amount)!=0) ORDER BY s.role,s.name")); }
    if (p === '/api/riders' && m === 'POST') { allow(TILL); return change(() => { const s = one('SELECT * FROM staff WHERE id=?', str(b.id)); need(s, 'Staff not found'); const a = int(b.amount, 'Amount', 1), out = b.dir === 'give'; if (!out) need(a <= one('SELECT COALESCE(SUM(amount),0) n FROM staff_moves WHERE staff_id=?', s.id).n, `That is more than ${s.name} is holding`); drawerMove(me, out ? -a : a, (out ? 'Given to ' : 'Received from ') + s.name); staffMove(me, s.id, out ? a : -a, out ? 'Top-up' : 'Handed in'); audit(me, out ? 'top-up' : 'cash handed in', `${s.name}: Rs ${a}`); }); }
    if (p === '/api/printers' && m === 'GET') { allow(TILL); const c = cfg(); return send(res, 200, await Promise.all(['receipt', 'kitchen'].map(async k => ({ k, ip: c[k + '_ip'], ok: c[k + '_ip'] ? await reach(c[k + '_ip']) : null })))); }
    if (p === '/api/printers' && m === 'POST') { allow(TILL); const k = b.k === 'kitchen' ? 'kitchen' : 'receipt'; return change(() => addJob(k, 'Test print', Buffer.from(`\x1b@${C}${BIG}TEST${NORM}\n${k} printer\n${clock(now())}${CUT}`, 'latin1'))); }
    if (p === '/api/holds' && m === 'GET') { allow(FRONT); return send(res, 200, all('SELECT * FROM holds ORDER BY at').map(h => ({ ...h, data: JSON.parse(h.data) }))); }
    if (p === '/api/holds' && m === 'POST') { allow(FRONT); return change(() => { if (b.remove) { need(run('DELETE FROM holds WHERE id=?', str(b.remove)).changes, 'Someone else already opened this order'); return; } need(isUuid(b.id) && b.data && Array.isArray(b.data.lines) && b.data.lines.length, 'Add at least one item'); run('INSERT OR REPLACE INTO holds VALUES(?,?,?,?,?)', b.id, str(b.label, 60), JSON.stringify(b.data), me.name, now()); }); }
    if (p === '/api/customers' && m === 'GET') { allow(FRONT); const s = '%' + str(url.searchParams.get('q'), 60).replace(/[%_]/g, '') + '%'; return send(res, 200, all("SELECT c.*,(SELECT COUNT(*) FROM orders o WHERE o.phone=c.phone AND o.status!='cancelled') n,(SELECT COALESCE(SUM(total),0) FROM orders o WHERE o.phone=c.phone AND o.status!='cancelled') spent,(SELECT COALESCE(SUM(total-paid),0) FROM orders o WHERE o.phone=c.phone AND o.credit=1 AND o.status!='cancelled') credit FROM customers c WHERE c.phone LIKE ? OR c.name LIKE ? ORDER BY c.at DESC LIMIT 100", s, s)); }
    if (p === '/api/customer' && m === 'GET') { allow(FRONT); const ph = str(url.searchParams.get('phone'), 30); return send(res, 200, { customer: one('SELECT * FROM customers WHERE phone=?', ph) || null, orders: all('SELECT * FROM orders WHERE phone=? ORDER BY created_at DESC LIMIT 20', ph) }); }
    if (p === '/api/reservations' && m === 'GET') { allow(FRONT); const f = +url.searchParams.get('from') || 0, t = +url.searchParams.get('to') || 9e15; return send(res, 200, all("SELECT * FROM reservations WHERE at>=? AND at<? AND status!='cancelled' ORDER BY at LIMIT 300", f, t)); }
    if (p === '/api/reservations' && m === 'POST') { allow(FRONT); return change(() => {
      if (b.status) { need(['cancelled', 'noshow', 'seated'].includes(b.status), 'Bad status'); run('UPDATE reservations SET status=? WHERE id=?', b.status, str(b.id)); return; }
      const at = int(b.at, 'Time', 1, 1e14), id = isUuid(b.id) ? b.id : uuid(); need(str(b.name), 'Write a name'); need(at > now() - 3600e3, 'Choose a future time'); const t = one('SELECT * FROM tables WHERE id=? AND active=1', str(b.table_id)); need(t, 'Choose a table');
      const guests = int(b.guests, 'Guests', 1, 500); need(!one("SELECT 1 FROM reservations WHERE table_id=? AND id!=? AND status='booked' AND ABS(at-?)<5400000", t.id, id, at), `${t.name} is already booked within 90 minutes of that time`);
      run("INSERT INTO reservations VALUES(?,?,?,?,?,?,?,'booked',?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,phone=excluded.phone,guests=excluded.guests,table_id=excluded.table_id,at=excluded.at,note=excluded.note", id, str(b.name), str(b.phone, 30), guests, t.id, at, str(b.note), me.name); }); }
    if (p === '/api/tables/layout' && m === 'POST') { allow(BOSS); return change(() => { need(Array.isArray(b.tables), 'Bad request'); for (const t of b.tables) run('UPDATE tables SET x=?,y=? WHERE id=?', Math.max(0, Math.min(100, +t.x || 0)), Math.max(0, Math.min(100, +t.y || 0)), str(t.id)); }); }
    const im = p.match(/^\/api\/img\/([0-9a-f-]{36})$/); if (im) { const i = one('SELECT * FROM images WHERE id=?', im[1]); need(i, 'Not found', 404); res.writeHead(200, { 'Content-Type': i.mime, 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' }); return res.end(Buffer.from(i.data)); }
    if (p === '/api/img' && m === 'POST') { allow(BOSS); const x = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(b.data || ''); need(x && x[2].length < 9e5, 'Choose a smaller picture'); const id = uuid(); run('INSERT INTO images VALUES(?,?,?)', id, x[1], Buffer.from(x[2], 'base64')); return send(res, 200, { id }); }
    if (p === '/api/import' && m === 'POST') { allow(BOSS); return change(() => importMenu(b.text)); }
    if (p === '/api/stock' && m === 'GET') { allow(BOSS); return send(res, 200, { ings: all('SELECT * FROM ingredients WHERE active=1 ORDER BY name'), recipes: all('SELECT r.*, i.name, i.unit FROM recipes r JOIN ingredients i ON i.id=r.ingredient_id'), moves: all("SELECT m.*, i.name, i.unit FROM stock_moves m JOIN ingredients i ON i.id=m.ingredient_id WHERE m.kind NOT IN('sold','returned') ORDER BY m.id DESC LIMIT 40") }); }
    if (p === '/api/stock' && m === 'POST') { allow(BOSS); return change(() => { need(str(b.name) && str(b.unit), 'Write a name and a unit'); need(+b.low >= 0, 'Low level must be 0 or more'); const id = isUuid(b.id) ? b.id : uuid(); need(!one('SELECT 1 FROM ingredients WHERE lower(name)=lower(?) AND id!=?', str(b.name), id), 'That ingredient already exists'); if (b.active === false) run('DELETE FROM recipes WHERE ingredient_id=?', id); run('INSERT INTO ingredients(id,name,unit,low,active) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,unit=excluded.unit,low=excluded.low,active=excluded.active', id, b.active === false ? str(b.name, 60) + ' (removed ' + now() + ')' : str(b.name, 60), str(b.unit, 12), +b.low || 0, b.active === false ? 0 : 1); }); }
    if (p === '/api/stock/move' && m === 'POST') { allow(BOSS); return change(() => { const i = one('SELECT * FROM ingredients WHERE id=? AND active=1', str(b.id)), n = Number(b.qty); need(i, 'Ingredient not found'); need(b.qty !== '' && n >= 0 && n < 1e7 && ['received', 'waste', 'count'].includes(b.kind), 'Write a quantity'); stock(me, i.id, b.kind === 'received' ? n : b.kind === 'waste' ? -n : n - i.qty, b.kind, b.note); }); }
    if (p === '/api/recipe' && m === 'POST') { allow(BOSS); return change(() => { const it = one('SELECT * FROM items WHERE id=?', str(b.item_id)), size = str(b.size, 30); need(it, 'Choose an item'); run('DELETE FROM recipes WHERE item_id=? AND size=?', it.id, size); for (const l of b.lines || []) { const i = one('SELECT * FROM ingredients WHERE active=1 AND lower(name)=lower(?)', str(l.name)); need(i, `Add "${str(l.name, 40)}" as an ingredient first`); need(+l.qty > 0, 'Quantities must be above 0'); run('INSERT INTO recipes VALUES(?,?,?,?)', it.id, size, i.id, +l.qty); } }); }

    if (p === '/api/report' || p === '/api/report.csv') {
      allow([...BOSS, 'analyst']); const f = url.searchParams.get('from') || today(), t = url.searchParams.get('to') || f; const r = report(f, t); if (p === '/api/report') return send(res, 200, r);
      const cols = ['day', 'no', 'type', 'status', 'table_name', 'customer', 'phone', 'rider', 'subtotal', 'discount', 'tax', 'delivery_fee', 'total', 'paid', 'by_name', 'cancel_reason'];
      return send(res, 200, '\ufeff' + [cols.join(','), ...all('SELECT * FROM orders WHERE day BETWEEN ? AND ? ORDER BY day,no', f, t).map(o => cols.map(c => csvCell(o[c])).join(','))].join('\r\n'), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="orders-${f}-to-${t}.csv"` });
    }
    if (p === '/api/items' && m === 'POST') { allow(BOSS); return change(() => saveItem(b)); }
    if (p === '/api/categories' && m === 'POST') { allow(BOSS); return change(() => { need(str(b.name), 'Write a name'); if (b.active === false) need(!one('SELECT 1 FROM items WHERE category_id=? AND active=1', str(b.id)), 'Move or remove its items first'); run('INSERT INTO categories(id,name,sort,active) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,active=excluded.active', isUuid(b.id) ? b.id : uuid(), str(b.name, 60), one('SELECT COALESCE(MAX(sort),0)+1 n FROM categories').n, b.active === false ? 0 : 1); }); }
    if (p === '/api/tables' && m === 'POST') { allow(BOSS); return change(() => { need(str(b.name) && str(b.area), 'Write a table name and an area'); if (b.active === false) need(!one("SELECT 1 FROM orders WHERE table_id=? AND status NOT IN('completed','cancelled')", str(b.id)), 'This table has an open order'); run('INSERT INTO tables(id,name,area,active,seats) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,area=excluded.area,active=excluded.active,seats=excluded.seats', isUuid(b.id) ? b.id : uuid(), str(b.name, 40), str(b.area, 40), b.active === false ? 0 : 1, int(b.seats || 4, 'Seats', 1, 100)); }); }
    if (p === '/api/staff' && m === 'GET') { allow(['admin']); return send(res, 200, all('SELECT s.id,s.name,s.role,s.phone,COALESCE((SELECT SUM(amount) FROM staff_moves WHERE staff_id=s.id),0) balance FROM staff s WHERE active=1 ORDER BY name')); }
    if (p === '/api/staff' && m === 'POST') { allow(['admin']); return change(() => {
      need(str(b.name), 'Write a name'); need(ROLES.includes(b.role), 'Choose a role'); const old = one('SELECT * FROM staff WHERE id=?', str(b.id));
      if (b.pin) need(validPin(b.pin), 'The PIN must be 4 to 8 digits'); need(b.pin || (old && old.pin) || b.role === 'rider', 'Set a PIN'); const pin = b.pin ? hashPin(String(b.pin)) : old ? old.pin : null, active = b.active === false ? 0 : 1, id = old ? old.id : uuid();
      if (!active) need(!one('SELECT COALESCE(SUM(amount),0) n FROM staff_moves WHERE staff_id=?', id).n, 'Receive the cash this person is holding first');
      run('INSERT INTO staff(id,name,role,pin,active,phone) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET phone=excluded.phone,name=excluded.name,role=excluded.role,pin=excluded.pin,active=excluded.active', id, str(b.name, 60), b.role, pin, active, str(b.phone, 30));
      need(one("SELECT 1 FROM staff WHERE role='admin' AND active=1"), 'Keep at least one admin'); if (old && (b.pin || !active)) run('DELETE FROM sessions WHERE staff_id=? AND token!=?', id, sha(token)); audit(me, 'staff', `${str(b.name)} (${b.role})${active ? '' : ' removed'}`); }); }
    if (p === '/api/settings' && m === 'POST') { allow(['admin']); const r = change(() => {
      const ip = /^$|^(\d{1,3}\.){3}\d{1,3}(:\d{1,5})?$/; need(ip.test(str(b.receipt_ip)) && ip.test(str(b.kitchen_ip)), 'Write printer addresses like 192.168.1.50');
      need(+b.tax_rate >= 0 && +b.tax_rate <= 100, 'Tax must be 0 to 100'); int(b.delivery_fee, 'Delivery charge'); int(b.day_start, 'Day start hour', 0, 12); int(b.takeaway_min, 'Takeaway time', 1, 600); int(b.delivery_min, 'Delivery time', 1, 600); int(b.cashier_discount, 'Cashier discount', 0, 100); need(str(b.name), 'Write the restaurant name'); need(['42', '32'].includes(String(b.paper)), 'Choose a paper size');
      if (str(b.cloud_url)) { let u; try { u = new URL(b.cloud_url); } catch {} need(u && (u.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(u.hostname)), 'The online address must start with https://'); }
      for (const k of Object.keys(defaults)) if (k in b && !(k === 'cloud_key' && b[k] === '********')) setCfg(k, str(b[k], 300)); audit(me, 'settings', 'Settings changed'); }); sync.online = null; syncNow(); return r; }
    if (p === '/api/prints' && m === 'GET') { allow(TILL); return send(res, 200, all("SELECT id,target,title,tries,error,at FROM print_jobs WHERE status='waiting' ORDER BY id")); }
    if (p === '/api/prints/clear' && m === 'POST') { allow(BOSS); return change(() => { run("UPDATE print_jobs SET status='dropped',data=NULL WHERE status='waiting'"); }); }
    send(res, 404, { error: 'Not found' });
  });
}

// =====================================================================
function cloud() {
  db.exec(`CREATE TABLE IF NOT EXISTS branches(id TEXT PRIMARY KEY, name TEXT NOT NULL, key TEXT NOT NULL UNIQUE, seen INT);
  CREATE TABLE IF NOT EXISTS docs(branch TEXT, kind TEXT, id TEXT, rev INT, day TEXT, data TEXT, PRIMARY KEY(branch,kind,id)); CREATE INDEX IF NOT EXISTS dd ON docs(day,kind);`);
  if (process.argv[2] === 'add-branch') {
    const name = str(process.argv.slice(3).join(' '), 80); if (!name) { console.log('Usage: node server.js add-branch "Branch name"'); process.exit(1); }
    const key = crypto.randomBytes(24).toString('hex'); run('INSERT INTO branches VALUES(?,?,?,NULL)', uuid(), name, sha(key)); console.log(`Branch: ${name}\nBranch key (shown once): ${key}`); process.exit(0);
  }
  const PW = process.env.OWNER_PASSWORD || ''; if (PW.length < 10) { console.error('Set OWNER_PASSWORD (10 characters or more) before starting.'); process.exit(1); }
  const sessions = new Map();
  serve(async (req, res, url) => {
    const p = url.pathname;
    if (p === '/api/sync' && req.method === 'POST') {
      const br = one('SELECT * FROM branches WHERE key=?', sha((req.headers.authorization || '').replace(/^Bearer /, ''))); need(br, 'Unknown branch', 401);
      const b = await body(req, 2e7); need(Array.isArray(b.items) && b.items.length <= 100, 'Bad request');
      tx(() => { for (const i of b.items) { need(['order', 'shift'].includes(i.kind) && isUuid(i.id) && Number.isInteger(i.rev) && isDay(i.day), 'Bad record'); run('INSERT INTO docs VALUES(?,?,?,?,?,?) ON CONFLICT(branch,kind,id) DO UPDATE SET rev=excluded.rev,day=excluded.day,data=excluded.data WHERE excluded.rev>docs.rev', br.id, i.kind, i.id, i.rev, i.day, JSON.stringify(i.data)); } run('UPDATE branches SET seen=? WHERE id=?', now(), br.id); });
      return send(res, 200, { ok: b.items.length });
    }
    if (p === '/') return page(res, 'web/owner/index.html');
    sameSite(req);
    if (p === '/api/login' && req.method === 'POST') { const b = await body(req); if (b.logout) { sessions.delete(sha(cookie(req, 'own'))); return send(res, 200, {}); } guard('owner', () => crypto.timingSafeEqual(Buffer.from(sha(String(b.password || ''))), Buffer.from(sha(PW)))); const t = crypto.randomBytes(32).toString('hex'); sessions.set(sha(t), now() + 12 * 3600e3); return send(res, 200, {}, { 'Set-Cookie': `own=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${process.env.INSECURE_LOCAL ? '' : '; Secure'}` }); }
    need((sessions.get(sha(cookie(req, 'own'))) || 0) > now(), 'Please log in', 401);
    if (p === '/api/branches' && req.method === 'POST') { const b = await body(req), key = crypto.randomBytes(24).toString('hex'); if (b.id) need(run('UPDATE branches SET key=? WHERE id=?', sha(key), str(b.id)).changes, 'Branch not found', 404); else { need(str(b.name), 'Write a branch name'); run('INSERT INTO branches VALUES(?,?,?,NULL)', uuid(), str(b.name, 80), sha(key)); } return send(res, 200, { key }); }
    if (p === '/api/sales') {
      const day = url.searchParams.get('day'); need(isDay(day), 'Choose a date');
      return send(res, 200, all('SELECT id,name,seen FROM branches ORDER BY name').map(b => {
        const os = all("SELECT data FROM docs WHERE branch=? AND kind='order' AND day=?", b.id, day).map(r => JSON.parse(r.data)), ok = os.filter(o => o.status !== 'cancelled' && o.status !== 'scheduled');
        return { ...b, sales: ok.reduce((s, o) => s + o.total, 0), orders: ok.length, unpaid: ok.reduce((s, o) => s + o.total - o.paid, 0), cancelled: os.filter(o => o.status === 'cancelled').length, list: os.sort((a, c) => c.no - a.no).map(o => ({ no: o.no, type: o.type, status: o.status, total: o.total, paid: o.paid, at: o.created_at, items: o.items.map(i => `${i.qty} x ${i.name}`).join(', ') })) };
      }));
    }
    send(res, 404, { error: 'Not found' });
  });
}
