// Lets server.js run inside the browser for the demo. Not used by the real POS.
import { Buffer } from 'buffer';
const real = globalThis.setInterval.bind(globalThis);
const every = (f, ms) => { real(f, ms); return { unref() {} }; };
const proc = { env: {}, argv: [], removeAllListeners() {}, exit() {} };
export { Buffer, every as setInterval, proc as process };
