// Makes web/index.html: the whole POS in one page with sample data. Run: npm run demo
const fs = require('fs'), path = require('path'), esbuild = require('esbuild'), root = path.join(__dirname, '..'), node = path.join(__dirname, 'node.js');
const js = esbuild.buildSync({ entryPoints: [path.join(__dirname, 'entry.js')], bundle: true, minify: true, write: false, platform: 'browser', format: 'iife', loader: { '.wasm': 'binary' }, inject: [path.join(__dirname, 'shims.js')], define: { __dirname: '"/"' }, alias: Object.fromEntries(['http', 'fs', 'path', 'crypto', 'net', 'os', 'node:sqlite', 'node:fs', 'node:crypto'].map(m => [m, node])), logLevel: 'error' }).outputFiles[0].text;
let h = fs.readFileSync(path.join(root, 'public/pos.html'), 'utf8');
const R = (a, b) => { if (h.split(a).length !== 2) throw Error('Build: expected once: ' + a); h = h.replace(a, () => b); };
R('url(/manrope.woff2)', `url(data:font/woff2;base64,${fs.readFileSync(path.join(root, 'public/manrope.woff2')).toString('base64')})`);
R('<title>Galla POS</title>', '<meta name="robots" content="noindex"><title>POS demo</title>');
R('<div id="root"></div>', '<div id="root"><div style="height:100dvh;display:grid;place-items:center;font-weight:700">Loading demo...</div></div>');
R('<span class="sp"></span><button id="pr"', '<span class="sp"></span><span class="chip" style="background:#fef1d0;color:#7a5200" title="Sample data. Refresh the page to start again.">Demo</span><button id="pr"');
R('placeholder="Enter your PIN"', 'placeholder="Demo PIN is 1234"');
R('boot().catch(', 'DEMO.ready.then(boot).catch(');
h = h.replace(/\/api\/img\/\$\{([^}]+)\}/g, (_, x) => `\${DEMO.img(${x})}`);
R("<script>\n'use strict';", `<script>${js.replace(/<\/script/gi, '<\\/script')}</script>\n<script>\n'use strict';`);
fs.writeFileSync(path.join(root, 'web/index.html'), h); console.log('web/index.html', Math.round(h.length / 1024) + ' KB');
