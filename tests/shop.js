'use strict';
const { spawn, execFileSync } = require('child_process'), net = require('net'), fs = require('fs'), assert = require('assert'), crypto = require('crypto');
const APP = require('path').join(__dirname, '../server.js'), D = require('path').join(require('os').tmpdir(), 'galla-test-1'); fs.rmSync(D, { recursive: true, force: true });
const wait = ms => new Promise(r => setTimeout(r, ms)), id = () => crypto.randomUUID();
const cenv = { ...process.env, MODE: 'cloud', PORT: '4101', DATA_DIR: D + '/cloud', OWNER_PASSWORD: 'test-owner-password', INSECURE_LOCAL: '1' }, senv = { ...process.env, PORT: '4100', DATA_DIR: D + '/shop', SYNC_MS: '500' };
const start = env => spawn('node', [APP], { env, stdio: ['ignore', 'ignore', 'inherit'] });
function client(base) { let ck = ''; return async (p, b, want = 200) => { const r = await fetch(base + p, b ? { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: ck }, body: JSON.stringify(b) } : { headers: { cookie: ck } }); const s = r.headers.get('set-cookie'); if (s) ck = s.split(';')[0]; const t = await r.text(); assert.equal(r.status, want, p + ' ' + t); try { return JSON.parse(t); } catch { return t; } }; }
let n = 0; const ok = m => console.log('ok', ++n, m);
(async () => {
  const key = execFileSync('node', [APP, 'add-branch', 'Main branch'], { env: cenv }).toString().match(/: ([0-9a-f]{48})/)[1];
  let shop = start(senv), cl; await wait(900);
  const a = client('http://localhost:4100/api/');
  await a('setup', { restaurant: 'Demo Burgers', name: 'Owner', pin: '1234', sample: 'demo' }); await client('http://localhost:4100/api/')('setup', { restaurant: 'x', name: 'x', pin: '1234' }, 403); ok('setup only once');
  let boot = await a('boot'); const it = x => boot.items.find(i => i.name === x);
  await client('http://localhost:4100/api/')('orders', null, 401); ok('login needed');
  await a('staff', { name: 'Cash', role: 'cashier', pin: '1111' }); await a('staff', { name: 'Wait', role: 'waiter', pin: '2222' }); await a('staff', { name: 'Ali', role: 'rider' });
  const st = await a('staff'), as = async (nm, pin) => { const c = client('http://localhost:4100/api/'); await c('login', { id: st.find(s => s.name === nm).id, pin }); return c; }; const c = await as('Cash', '1111'), w = await as('Wait', '2222');
  const S = { ...boot.cfg, tax_rate: '5', delivery_fee: '50', kitchen_ip: '127.0.0.1:9101', receipt_ip: '127.0.0.1:9102', cloud_url: 'http://localhost:4101', cloud_key: key }; await a('settings', S); await c('settings', S, 403); ok('only admin changes settings');
  // cloud is down here = no internet
  const oid = id(), body = { id: oid, type: 'walkin', items: [{ id: it('Zinger Burger').id, qty: 2, note: 'No mayo' }, { id: it('Cheese Pizza').id, size: 'Large', qty: 1 }], discount: 100 };
  let o = await c('orders', body); assert.equal(o.subtotal, 2350); assert.equal(o.tax, 113); assert.equal(o.total, 2363); const again = await c('orders', body); assert.equal(again.no, o.no); assert.equal((await c('orders')).length, 1); ok('totals right, repeat send makes no duplicate');
  await c('orders', { ...body, id: id(), discount: 900 }, 403); assert.equal((await c('orders')).length, 1); ok('big discount refused and rolled back');
  await c(`orders/${oid}/pay`, { id: id(), method: 'cash', amount: 100 }, 409); await c('shift/open', { opening: 1000 });
  await w(`orders/${oid}/pay`, { id: id(), method: 'cash', amount: 100 }, 403); const pid = id();
  await c(`orders/${oid}/status`, { status: 'completed' }, 400); await c(`orders/${oid}/pay`, { id: pid, method: 'cash', amount: 1000 }); await c(`orders/${oid}/pay`, { id: pid, method: 'cash', amount: 1000 }); await c(`orders/${oid}/pay`, { id: id(), method: 'jazzcash', amount: 9999 }, 400); o = await c(`orders/${oid}/pay`, { id: id(), method: 'jazzcash', amount: 1363 }); assert.equal(o.paid, o.total); await c(`orders/${oid}/status`, { status: 'completed' }); ok('split payment, repeat payment not doubled');
  const t = boot.tables[0], d1 = id(); await w('orders', { id: d1, type: 'dinein', table_id: t.id, items: [{ id: it('Soft Drink 345 ml').id, qty: 2 }] }); await w('orders', { id: id(), type: 'dinein', table_id: t.id, items: [{ id: it('Mineral Water').id, qty: 1 }] }, 400); const bt = id(); await w(`orders/${d1}/items`, { batch: bt, items: [{ id: it('Hot Shots').id, qty: 1 }] }); o = await w(`orders/${d1}/items`, { batch: bt, items: [{ id: it('Hot Shots').id, qty: 1 }] }); assert.equal(o.subtotal, 580); assert.equal(o.status, 'placed'); ok('table order with added items');
  const dl = id(); await c('orders', { id: dl, type: 'delivery', items: [{ id: it('Chicken Wrap').id, qty: 1 }] }, 400); o = await c('orders', { id: dl, type: 'delivery', phone: '0300', address: 'Test street', items: [{ id: it('Chicken Wrap').id, qty: 1 }] }); assert.equal(o.total, 380 + 19 + 50); await c(`orders/${dl}/rider`, { rider: st.find(s => s.name === 'Ali').id }); await c(`orders/${dl}/pay`, { id: id(), method: 'cash', amount: 449 }); await c(`orders/${dl}/cancel`, { reason: 'x' }, 403); o = await a(`orders/${dl}/cancel`, { reason: 'Customer refused' }); assert.equal(o.paid, 0); ok('delivery, manager-only cancel, refund');
  await c('shift/cash', { dir: 'out', amount: 200, reason: 'Gas' }); assert.equal((await c('shift')).shift.expected, 1800); ok('drawer cash 1000 + 1000 + 449 - 449 - 200 = 1800');
  await wait(2500); let s = (await a('boot')).status; assert.equal(s.online, false); assert(s.waiting >= 4); assert(s.prints >= 1); ok(`no internet and no printer: selling works, ${s.waiting} records and prints wait`);
  // power cut
  shop.kill('SIGKILL'); await wait(300); shop = start(senv); await wait(900); assert.equal((await a('orders')).length, 3); s = (await a('boot')).status; assert(s.waiting >= 4); ok('nothing lost after sudden power cut');
  // printer and internet come back
  const got = { 9101: '', 9102: '' }; for (const p of [9101, 9102]) net.createServer(x => x.on('data', d => got[p] += d.toString('latin1'))).listen(p); cl = start(cenv); await a(`orders/${oid}/print`, { what: 'receipt' }); await wait(6500);
  assert.match(got[9101], /2 x Zinger Burger/); assert.match(got[9101], /No mayo/); assert.match(got[9101], /ADDED ITEMS/); assert.equal((got[9101].match(/Hot Shots/g) || []).length, 1); assert.match(got[9102], /TOTAL Rs +2363/); ok('waiting prints came out once each');
  s = (await a('boot')).status; assert.equal(s.online, true); assert.equal(s.waiting, 0); const ow = client('http://localhost:4101/api/'); await ow('sales?day=2026-01-01', null, 401); await ow('login', { password: 'wrong' }, 401); await ow('login', { password: 'test-owner-password' }); const day = boot.day; let br = (await ow('sales?day=' + day))[0], r = await a('report'); assert.equal(br.sales, r.sum.sales); assert.equal(br.orders, 2); assert.equal(br.cancelled, 1); ok(`internet back: owner dashboard matches shop (Rs ${br.sales})`);
  await c(`orders/${d1}/pay`, { id: id(), method: 'raast', amount: 609 }); await wait(1500); br = (await ow('sales?day=' + day))[0]; assert.equal(br.unpaid, 0); ok('later payment updates online');
  await fetch('http://localhost:4101/api/sync', { method: 'POST', headers: { Authorization: 'Bearer bad' }, body: '{}' }).then(r => assert.equal(r.status, 401)); const evil = await fetch('http://localhost:4100/api/logout', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' }, body: '{}' }); assert.equal(evil.status, 403); ok('wrong key and other websites refused');
  s = await c('shift/close', { counted: 1750 }); assert.equal(s.expected - s.counted, 50); assert.match(await a('report.csv'), /^\ufeff?day,no/); await c('report', null, 403); assert(fs.readdirSync(D + '/shop/backups').length); ok('shift close shows Rs 50 short, Excel export, backup file');
  const cid = st.find(s => s.name === 'Cash').id, x = client('http://localhost:4100/api/'); for (let i = 0; i < 5; i++) await x('login', { id: cid, pin: '0000' }, 401); await x('login', { id: cid, pin: '1111' }, 429); ok('PIN guessing is blocked');
  // 60 orders at once from many devices
  await Promise.all(Array.from({ length: 60 }, () => a('orders', { id: id(), type: 'takeaway', items: [{ id: it('Plain Fries').id, qty: 1 }] }))); const nos = (await a('orders')).map(o => o.no); assert.equal(new Set(nos).size, 63); ok('60 orders at once, all numbers unique');
  if (process.argv[2] === 'keep') { console.log('KEEP'); return; } shop.kill(); cl.kill(); process.exit(0);
})().catch(e => { console.error('FAILED', e); process.exit(1); });
