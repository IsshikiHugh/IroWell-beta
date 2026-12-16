// The page's plumbing over HTTP, with no state: the files it loads (its own ui/, the plugins', the packages'), and a
// WebSocket's frames (the page's event stream: main.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PLUGINS_DIR } from './plugins.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NM = path.join(HERE, 'node_modules');
const STATIC = { // url prefix -> directory; files are served only from inside these
  '/ui/': path.join(HERE, 'ui'),
  '/plugins/': PLUGINS_DIR,
  '/vendor/marked/': path.join(NM, 'marked/lib'),
  '/vendor/purify/': path.join(NM, 'dompurify/dist'),
  '/vendor/katex/': path.join(NM, 'katex/dist'),
  '/vendor/diff/': path.join(NM, 'diff/libesm'),
  '/vendor/hljs/': path.join(NM, '@highlightjs/cdn-assets'),
  '/vendor/mermaid/': path.join(NM, 'mermaid/dist'),
};
const MIME = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.svg': 'image/svg+xml' };

export function serveStatic(pathname, res, req) {
  const prefix = Object.keys(STATIC).find((p) => pathname.startsWith(p));
  if (!prefix) return false;
  const base = STATIC[prefix];
  let rel;
  try { rel = decodeURIComponent(pathname.slice(prefix.length - 1)); } catch { rel = ''; } // malformed %-escape
  const file = path.resolve(base, '.' + rel);
  const type = MIME[path.extname(file)];
  if (!file.startsWith(base + path.sep) || !type || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404).end();
    return true;
  }
  if (prefix === '/ui/' || prefix === '/plugins/') res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
  else {
    // The packages (/vendor/): asked again each time, and a 304 while the file is the same. Kept a day without
    // asking, an upgraded package (one whose chunks are named by their hash: mermaid) stayed the old one in the
    // browser, which then asked for chunks that are gone.
    const st = fs.statSync(file), etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
    if (req?.headers['if-none-match'] === etag) { res.writeHead(304, { etag, 'cache-control': 'no-cache' }).end(); return true; }
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache', etag });
  }
  fs.createReadStream(file).on('error', () => res.destroy()).pipe(res); // (unreadable after all: the request fails)
  return true;
}

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'; // (RFC 6455's)
// The WebSocket asked for on `socket` (its upgrade checked already; `key`: its Sec-WebSocket-Key), accepted:
// { frame(op, payload), close(code) }. What the page sends on it is answered here.
export function webSocket(socket, key) {
  socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${createHash('sha1').update(key + WS_GUID).digest('base64')}`, '', ''].join('\r\n'));
  socket.setNoDelay(true);
  const frame = (op, payload) => {
    if (!socket.writable) return false;
    const n = payload.length, head = Buffer.alloc(n < 126 ? 2 : n < 65536 ? 4 : 10);
    head[0] = 0x80 | op;
    if (n < 126) head[1] = n;
    else if (n < 65536) { head[1] = 126; head.writeUInt16BE(n, 2); }
    else { head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
    return socket.write(Buffer.concat([head, payload]));
  };
  const close = (code) => { const b = Buffer.alloc(2); b.writeUInt16BE(code); frame(8, b); socket.end(); };
  // What the page sends: a close, or a ping (a browser sends no data on it). Frames from it are masked.
  let buf = Buffer.alloc(0);
  socket.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      if (buf.length < 2) return;
      const op = buf[0] & 15;
      let n = buf[1] & 127, at = 2;
      if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); at = 4; }
      else if (n === 127) { if (buf.length < 10) return; n = Number(buf.readBigUInt64BE(2)); at = 10; }
      const masked = buf[1] & 128;
      if (buf.length < at + (masked ? 4 : 0) + n) return;
      const mask = masked ? buf.subarray(at, at + 4) : null;
      const body = Buffer.from(buf.subarray(at + (masked ? 4 : 0), at + (masked ? 4 : 0) + n));
      if (mask) for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
      buf = buf.subarray(at + (masked ? 4 : 0) + n);
      if (op === 8) return close(1000);
      if (op === 9) frame(10, body);
    }
  });
  return { frame, close };
}
