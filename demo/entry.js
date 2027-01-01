const initSqlJs = require('sql.js/dist/sql-wasm.js'), { Buffer } = require('buffer'), wasm = require('sql.js/dist/sql-wasm.wasm');
let jar = '';
function call(url, method = 'GET', body, stream) {
  return new Promise(ok => {
    const on = {}, h = {}, req = { method, url, headers: { cookie: jar, host: 'demo', 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.1' }, destroy() {}, on(k, f) { on[k] = f; if (k === 'end') queueMicrotask(() => { if (body) on.data && on.data(Buffer.from(body)); f(); }); return req; } };
    const keep = x => { for (const k in x) h[k.toLowerCase()] = x[k]; }; let code = 200;
    const res = { headersSent: false, setHeader(k, v) { h[k.toLowerCase()] = v; }, writeHead(c, x) { code = c; keep(x); res.headersSent = true; }, write(t) { if (stream && t.startsWith('data')) setTimeout(stream, 0); }, end(t) { if (h['set-cookie']) jar = h['set-cookie'].split(';')[0]; ok(new Response(t, { status: code, headers: { 'Content-Type': h['content-type'] || 'text/plain' } })); } };
    globalThis.__demoHandler(req, res); if (stream) ok({ close() { on.close && on.close(); } });
  });
}
const api = async (p, b) => { const r = await call('/api/' + p, b ? 'POST' : 'GET', b && JSON.stringify(b)), j = await r.json(); if (!r.ok) throw Error(p + ': ' + j.error); return j; };
const net = window.fetch.bind(window); window.fetch = (u, o = {}) => typeof u === 'string' && u.startsWith('/api/') ? call(u, o.method, o.body) : net(u, o);
window.EventSource = class { constructor(u) { setTimeout(() => this.onopen && this.onopen(), 0); call(u, 'GET', null, () => this.onmessage && this.onmessage()).then(c => { this.c = c; if (this.done) c.close(); }); } close() { this.done = true; if (this.c) this.c.close(); } };
document.addEventListener('click', async e => { const a = e.target.closest('a[href^="/api/"]'); if (!a) return; e.preventDefault(); const l = document.createElement('a'); l.href = URL.createObjectURL(await (await call(a.getAttribute('href'))).blob()); l.download = 'orders-demo.csv'; l.click(); });

async function seed() {
  const id = () => crypto.randomUUID ? crypto.randomUUID() : require('./node.js').randomUUID(), sql = (s, a) => globalThis.__demoDb.run(s, a);
  await api('setup', { restaurant: 'Demo Burgers', name: 'Demo Owner', pin: '1234', sample: 'demo' });
  for (const [name, role] of [['Sara', 'manager'], ['Bilal', 'cashier'], ['Hamza', 'waiter'], ['Kitchen', 'kitchen'], ['Usman', 'rider'], ['Imran', 'rider']]) await api('staff', { name, role, pin: role === 'rider' ? '' : '1234' });
  let B = await api('boot'); await api('settings', { ...B.cfg, delivery_fee: '50', address: 'Sample address', phone: '0300 0000000' }); B = await api('boot'); const it = n => B.items.find(i => i.name === n);
  for (const [n, tag] of [['Zinger Burger', 'Popular'], ['Fajita Pizza', 'Popular'], ['Loaded Fries', 'Spicy'], ['Hot Shots', 'Spicy']]) await api('items', { ...it(n), kitchen: !!it(n).kitchen, available: true, active: true, tags: [tag] });
  for (const [name, unit, low, qty] of [['Chicken', 'kg', 5, 18], ['Burger buns', 'pcs', 30, 120], ['Cheese', 'kg', 3, 2], ['Fries', 'kg', 5, 14]]) { await api('stock', { name, unit, low }); await api('stock/move', { id: (await api('stock')).ings.find(i => i.name === name).id, kind: 'received', qty }); }
  await api('recipe', { item_id: it('Zinger Burger').id, size: '', lines: [{ name: 'Chicken', qty: 0.15 }, { name: 'Burger buns', qty: 1 }] });
  await api('shift/open', { opening: 5000 });
  const people = [['Customer A', '0300 0000001', 'Sample street 12'], ['Customer B', '0300 0000002', 'Sample street 45'], ['Customer C', '0300 0000003', 'Sample street 7']];
  // type, items, minutes ago, payment, final status, table number, guests
  const list = [['walkin', ['Zinger Burger:2', 'Soft Drink 345 ml:2'], 200, 'cash', 'completed'], ['takeaway', ['Fajita Pizza:1:Large'], 185, 'easypaisa', 'completed'], ['delivery', ['Double Decker:2', 'Loaded Fries:1'], 170, 'cash', 'completed'], ['dinein', ['Beef Burger:3', 'Plain Fries:2', 'Soft Drink 1.5 L:1'], 160, 'card', 'completed', 0, 3], ['walkin', ['Chicken Wrap:2'], 140, 'jazzcash', 'completed'], ['takeaway', ['Zinger Burger:4', 'Nuggets 6 pcs:1'], 120, 'cash', 'completed'], ['delivery', ['Chicken Tikka Pizza:1:Medium', 'Garlic Mayo:2'], 95, 'raast', 'completed'], ['walkin', ['Zinger Paratha:2', 'Mineral Water:2'], 80, 'cash', 'completed'],
    ['dinein', ['Chicken Tikka Pizza:1:Large', 'Hot Shots:2', 'Soft Drink 1.5 L:1'], 68, null, 'ready', 0, 4], ['dinein', ['Zinger Burger:2', 'Loaded Fries:1'], 38, null, 'ready', 2, 2], ['delivery', ['Cheese Pizza:1:Large', 'Plain Fries:1'], 22, null, 'preparing'], ['dinein', ['Beef Burger:1', 'Chicken Burger:1'], 9, null, 'preparing', 5, 2], ['takeaway', ['Malai Boti Paratha:3'], 5, 'cash', 'placed'], ['walkin', ['Double Decker:1', 'Soft Drink 345 ml:1'], 2, 'cash', 'placed']];
  const riders = B.team.filter(t => t.role === 'rider'); let k = 0;
  for (const [type, lines, ago, method, status, table, guests] of list) {
    const oid = id(), c = type === 'delivery' ? people[k++ % 3] : ['', '', ''];
    const o = await api('orders', { id: oid, type, items: lines.map(l => { const [n, qty, size] = l.split(':'); return { id: it(n).id, qty: +qty, size }; }), table_id: type === 'dinein' ? B.tables[table].id : '', guests: guests || 0, server: type === 'dinein' ? 'Hamza' : '', customer: c[0], phone: c[1], address: c[2] });
    if (type === 'delivery') await api(`orders/${oid}/rider`, { rider: riders[k % 2].id });
    if (method) await api(`orders/${oid}/pay`, { id: id(), method, amount: o.total });
    if (status !== 'placed') await api(`orders/${oid}/status`, { status: status === 'completed' ? 'ready' : status }); if (status === 'completed') await api(`orders/${oid}/status`, { status });
    sql('UPDATE orders SET created_at=created_at-?, due_at=due_at-? WHERE id=?', [ago * 60000, ago * 60000, oid]);
  }
  sql('UPDATE shifts SET opened_at=opened_at-?', [240 * 60000]);
  for (const [name, guests, t, h] of [['Guest A', 4, 1, 1], ['Guest B', 6, 6, 2.5]]) await api('reservations', { name, phone: '0300 0000009', guests, table_id: B.tables[t].id, at: Math.ceil((Date.now() + h * 36e5) / 9e5) * 9e5 });
}
window.DEMO = {
  ready: (async () => { globalThis.__SQL = await initSqlJs({ wasmBinary: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength) }); require('../server.js'); await seed(); })(),
  img: id => { const r = globalThis.__demoDb.exec('SELECT mime,data FROM images WHERE id=?', [id])[0]; return r ? `data:${r.values[0][0]};base64,${Buffer.from(r.values[0][1]).toString('base64')}` : ''; }
};
