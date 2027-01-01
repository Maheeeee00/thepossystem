// Small stand-ins for the Node modules server.js uses.
const { Buffer } = require('buffer');
function sha256(input) {
  const m = Buffer.from(input), K = [], H = []; let n = 2;
  const frac = x => ((x - Math.floor(x)) * 4294967296) | 0;
  while (K.length < 64) { let p = true; for (let i = 2; i * i <= n; i++) if (n % i === 0) { p = false; break; } if (p) { if (H.length < 8) H.push(frac(Math.sqrt(n))); K.push(frac(Math.cbrt(n))); } n++; }
  const l = ((m.length + 9 + 63) >> 6) << 6, b = new Uint8Array(l); b.set(m); b[m.length] = 128; const dv = new DataView(b.buffer); dv.setUint32(l - 4, m.length * 8); const r = (x, k) => (x >>> k) | (x << (32 - k)), w = new Int32Array(64);
  for (let o = 0; o < l; o += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getInt32(o + i * 4);
    for (let i = 16; i < 64; i++) { const a = w[i - 15], c = w[i - 2]; w[i] = (w[i - 16] + (r(a, 7) ^ r(a, 18) ^ (a >>> 3)) + w[i - 7] + (r(c, 17) ^ r(c, 19) ^ (c >>> 10))) | 0; }
    let [a, c, d, e, f, g, h, j] = H;
    for (let i = 0; i < 64; i++) { const t = (j + (r(f, 6) ^ r(f, 11) ^ r(f, 25)) + ((f & g) ^ (~f & h)) + K[i] + w[i]) | 0, u = ((r(a, 2) ^ r(a, 13) ^ r(a, 22)) + ((a & c) ^ (a & d) ^ (c & d))) | 0; j = h; h = g; g = f; f = (e + t) | 0; e = d; d = c; c = a; a = (t + u) | 0; }
    [a, c, d, e, f, g, h, j].forEach((v, i) => { H[i] = (H[i] + v) | 0; });
  }
  const out = Buffer.alloc(32); H.forEach((v, i) => out.writeInt32BE(v, i * 4)); return out;
}
class Stmt {
  constructor(s) { this.s = s; }
  rows(a, first) { const s = this.s, out = []; s.bind(a.map(v => v === undefined ? null : v)); while (s.step()) { out.push(s.getAsObject()); if (first) break; } s.reset(); return out; }
  all(...a) { return this.rows(a); } get(...a) { return this.rows(a, true)[0]; }
  run(...a) { this.rows(a); const d = globalThis.__demoDb; return { changes: d.getRowsModified(), lastInsertRowid: d.exec('SELECT last_insert_rowid()')[0].values[0][0] }; }
}
module.exports = {
  Buffer, sha256,
  randomUUID: () => { const h = module.exports.randomBytes(16); h[6] = h[6] & 15 | 64; h[8] = h[8] & 63 | 128; return h.toString('hex').replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5'); },
  randomBytes: n => Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(n))),
  createHash: () => { let v = ''; return { update(x) { v = x; return this; }, digest: e => sha256(v).toString(e) }; },
  scryptSync: (p, s) => sha256(s + ':' + p), timingSafeEqual: (a, b) => Buffer.compare(a, b) === 0,
  mkdirSync() {}, rmSync() {}, renameSync() {}, readFileSync: () => '', existsSync: () => true, readdirSync: () => [],
  join: (...a) => a.join('/'), networkInterfaces: () => ({}), connect() { throw new Error('No printer in the demo'); },
  createServer(h) { globalThis.__demoHandler = h; const s = { on: () => s, listen: () => s }; return s; },
  DatabaseSync: class { constructor() { globalThis.__demoDb = new globalThis.__SQL.Database(); } prepare(s) { return new Stmt(globalThis.__demoDb.prepare(s)); } exec(s) { globalThis.__demoDb.exec(s); } }
};
