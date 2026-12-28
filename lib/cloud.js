'use strict';
// Owner dashboard on Vercel. Data lives in Postgres (DATABASE_URL).
const crypto = require('crypto'), { Pool } = require('pg');
class Fail extends Error { constructor(code, msg) { super(msg); this.status = code; } }
const need = (ok, msg, code = 400) => { if (!ok) throw new Fail(code, msg); };
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const same = (a, b) => crypto.timingSafeEqual(Buffer.from(sha(a)), Buffer.from(sha(b)));
const isUuid = v => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v), isDay = v => /^\d{4}-\d\d-\d\d$/.test(v || '');

let pool, ready;
async function db(sql, args) {
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL; need(url, 'The database is not connected yet. Connect one in Vercel under Storage, then redeploy.', 503);
  if (!pool) { pool = new Pool({ connectionString: url, max: 3, idleTimeoutMillis: 5000, connectionTimeoutMillis: 10000 }); pool.on('error', e => console.error(e.message)); }
  if (!ready) ready = pool.query(`SELECT pg_advisory_lock(4711);
    CREATE TABLE IF NOT EXISTS branches(id uuid PRIMARY KEY, name text NOT NULL, key text NOT NULL UNIQUE, seen bigint);
    CREATE TABLE IF NOT EXISTS docs(branch uuid NOT NULL REFERENCES branches(id), kind text NOT NULL, id uuid NOT NULL, rev int NOT NULL, day text NOT NULL, data jsonb NOT NULL, PRIMARY KEY(branch,kind,id));
    CREATE INDEX IF NOT EXISTS docs_day ON docs(day,kind);
    CREATE TABLE IF NOT EXISTS tries(k text PRIMARY KEY, n int NOT NULL, until bigint NOT NULL);
    SELECT pg_advisory_unlock(4711);`).catch(e => { ready = null; throw e; });
  await ready; return (await pool.query(sql, args)).rows;
}

const password = () => { const p = process.env.OWNER_PASSWORD || ''; need(p.length >= 12, 'Set OWNER_PASSWORD (12 characters or more) in Vercel, then redeploy.', 503); return p; };
// Signed login cookie. Changing OWNER_PASSWORD logs everyone out.
const sign = exp => crypto.createHmac('sha256', sha('session:' + password())).update(String(exp)).digest('hex');
const cookie = exp => `own=${exp}.${exp ? sign(exp) : ''}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${exp ? 43200 : 0}${process.env.INSECURE_LOCAL ? '' : '; Secure'}`;
function owner(req) { const [exp, sig] = (((req.headers.cookie || '').match(/(?:^|;\s*)own=([^;]+)/) || [])[1] || '').split('.'); need(+exp > Date.now() && sig && same(sig, sign(exp)), 'Please log in', 401); }

async function body(req) {
  if (req.body !== undefined) return typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
  const parts = []; let n = 0; for await (const c of req) { n += c.length; need(n < 4.4e6, 'Too much data', 413); parts.push(c); } return parts.length ? JSON.parse(Buffer.concat(parts)) : {};
}
const handler = fn => async (req, res) => {
  const send = (code, data, headers = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers }); res.end(JSON.stringify(data)); };
  try {
    if (req.method !== 'GET') { need(/^application\/json/.test(req.headers['content-type'] || ''), 'Bad request', 415); if (req.headers.origin) { let h; try { h = new URL(req.headers.origin).host; } catch {} need(h === (req.headers['x-forwarded-host'] || req.headers.host), 'Bad origin', 403); } }
    await fn(req, send, new URL(req.url, 'http://x'));
  } catch (e) { if (e instanceof SyntaxError) return send(400, { error: 'Bad request' }); if (!e.status) console.error(e); send(e.status || 500, { error: e.status ? e.message : 'The online server had a problem. Try again.' }); }
};

exports.sync = handler(async (req, send) => {
  need(req.method === 'POST', 'Not allowed', 405);
  const [br] = await db('SELECT id FROM branches WHERE key=$1', [sha((req.headers.authorization || '').replace(/^Bearer /, ''))]); need(br, 'Unknown branch', 401);
  const { items } = await body(req); need(Array.isArray(items) && items.length <= 100, 'Bad request');
  for (const i of items) need(['order', 'shift'].includes(i.kind) && isUuid(i.id) && Number.isInteger(i.rev) && isDay(i.day) && i.data, 'Bad record');
  if (items.length) await db(`INSERT INTO docs SELECT $1::uuid, x.kind, x.id, x.rev, x.day, x.data FROM jsonb_to_recordset($2::jsonb) AS x(kind text, id uuid, rev int, day text, data jsonb)
    ON CONFLICT(branch,kind,id) DO UPDATE SET rev=excluded.rev, day=excluded.day, data=excluded.data WHERE excluded.rev>docs.rev`, [br.id, JSON.stringify(items)]);
  await db('UPDATE branches SET seen=$1 WHERE id=$2', [Date.now(), br.id]); send(200, { ok: items.length });
});
exports.login = handler(async (req, send) => {
  need(req.method === 'POST', 'Not allowed', 405);
  const b = await body(req); if (b.logout) return send(200, {}, { 'Set-Cookie': cookie(0) });
  const pw = password(), k = String(req.headers['x-forwarded-for'] || 'local').split(',')[0].trim().slice(0, 60), [t] = await db('SELECT * FROM tries WHERE k=$1', [k]);
  need(!t || +t.until < Date.now(), 'Too many wrong tries. Wait 5 minutes.', 429);
  if (!same(b.password || '', pw)) { await db('INSERT INTO tries VALUES($1,1,0) ON CONFLICT(k) DO UPDATE SET n=CASE WHEN tries.n>=5 THEN 1 ELSE tries.n+1 END, until=CASE WHEN tries.n>=4 THEN $2::bigint ELSE 0 END', [k, Date.now() + 3e5]); need(false, 'Wrong password', 401); }
  await db('DELETE FROM tries WHERE k=$1', [k]); send(200, {}, { 'Set-Cookie': cookie(Date.now() + 432e5) });
});
exports.sales = handler(async (req, send, url) => {
  owner(req); const day = url.searchParams.get('day'); need(isDay(day), 'Choose a date');
  const [brs, docs] = await Promise.all([db('SELECT id,name,seen FROM branches ORDER BY name'), db("SELECT branch,data FROM docs WHERE kind='order' AND day=$1", [day])]);
  send(200, brs.map(b => {
    const os = docs.filter(d => d.branch === b.id).map(d => d.data), ok = os.filter(o => !['cancelled', 'scheduled'].includes(o.status)), sum = f => ok.reduce((s, o) => s + f(o), 0);
    return { ...b, seen: b.seen ? +b.seen : null, sales: sum(o => o.total), orders: ok.length, unpaid: sum(o => o.total - o.paid), cancelled: os.filter(o => o.status === 'cancelled').length, list: os.sort((a, c) => c.no - a.no).map(o => ({ no: o.no, type: o.type, status: o.status, total: o.total, paid: o.paid, at: o.created_at, items: o.items.map(i => `${i.qty} x ${i.name}`).join(', ') })) };
  }));
});
exports.branches = handler(async (req, send) => {
  need(req.method === 'POST', 'Not allowed', 405); owner(req);
  const b = await body(req), key = crypto.randomBytes(24).toString('hex');
  if (b.id) { need(isUuid(b.id) && (await db('UPDATE branches SET key=$1 WHERE id=$2 RETURNING id', [sha(key), b.id])).length, 'Branch not found', 404); }
  else { const name = String(b.name || '').trim().slice(0, 80); need(name, 'Write a branch name'); await db('INSERT INTO branches VALUES($1,$2,$3,NULL)', [crypto.randomUUID(), name, sha(key)]); }
  send(200, { key });
});
