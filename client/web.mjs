// The page's plumbing over HTTP, with no state: the files it loads (its own ui/, the plugins', the packages'), and a
// WebSocket's frames (the page's event stream: main.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PLUGINS_DIR } from './plugins.mjs';
import { later } from '../server/shared.mjs';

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
// A file is this page's alone: no other site's page gets it as a script, a style or an image (main.mjs refuses those
// requests where the browser says whose they are; this tells the browser too), and it is the type said here, never guessed.
const OWN_ONLY = { 'cross-origin-resource-policy': 'same-origin', 'x-content-type-options': 'nosniff' };

export function serveStatic(pathname, res, req) {
  const prefix = Object.keys(STATIC).find((p) => pathname.startsWith(p));
  if (!prefix) return false;
  const base = STATIC[prefix];
  let rel;
  try { rel = decodeURIComponent(pathname.slice(prefix.length - 1)); } catch { rel = ''; } // malformed %-escape
  const file = path.resolve(base, '.' + rel);
  const type = MIME[path.extname(file)];
  let st = null;
  try { if (file.startsWith(base + path.sep) && type) st = fs.statSync(file, { bigint: true }); } catch {}
  if (!st?.isFile()) {
    res.writeHead(404).end();
    return true;
  }
  // Every file is asked for again on each page load, and answered 304 while it is the one the browser has (by its
  // size, the time it was written to the nanosecond, and which file it is: an editor that writes a new file in its
  // place counts too). So an edited page file, or an upgraded package, shows with the next load, as when nothing was
  // kept (the page's own files were sent whole on every load: some 90 requests, 1.7 MB, compiled again each time).
  // Never kept without asking: an upgraded package whose chunks are named by their hash (mermaid) stayed the old one
  // in the browser, which then asked for chunks that are gone.
  const etag = `"${st.size.toString(36)}-${st.mtimeNs.toString(36)}-${st.ino.toString(36)}"`;
  if (req?.headers['if-none-match'] === etag) { res.writeHead(304, { ...OWN_ONLY, etag, 'cache-control': 'no-cache' }).end(); return true; }
  res.writeHead(200, { ...OWN_ONLY, 'content-type': type, 'cache-control': 'no-cache', etag });
  fs.createReadStream(file).on('error', () => res.destroy()).pipe(res); // (unreadable after all: the request fails)
  return true;
}

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'; // (RFC 6455's)
const MAX_IN = 1 << 16; // the longest frame taken from a page
// A frame to a page as its bytes: the head, then `n` bytes that `fill(buf, at)` writes in place (no copy of them made).
function wsFrame(op, n, fill) {
  const at = n < 126 ? 2 : n < 65536 ? 4 : 10, buf = Buffer.allocUnsafe(at + n);
  buf[0] = 0x80 | op;
  if (n < 126) buf[1] = n;
  else if (n < 65536) { buf[1] = 126; buf.writeUInt16BE(n, 2); }
  else { buf[1] = 127; buf.writeBigUInt64BE(BigInt(n), 2); }
  fill(buf, at);
  return buf;
}
// A text frame of `text`, for a WebSocket's `raw`: an event goes to every page of its server, encoded once.
export const textFrame = (text) => wsFrame(1, Buffer.byteLength(text), (buf, at) => buf.write(text, at));
// The WebSocket asked for on `socket` (its upgrade checked already; `key`: its Sec-WebSocket-Key), accepted:
// { frame(op, payload), close(code) }. What the page sends on it is answered here.
export function webSocket(socket, key) {
  socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${createHash('sha1').update(key + WS_GUID).digest('base64')}`, '', ''].join('\r\n'));
  socket.setNoDelay(true);
  // (`raw`: a frame made already, textFrame's: the same bytes go to every page)
  const raw = (bytes) => socket.writable && socket.write(bytes);
  const frame = (op, payload) => raw(wsFrame(op, payload.length, (buf, at) => payload.copy(buf, at)));
  // Closed (refused, or the page closed it): nothing more is read from it, and it is let go of even when the other end
  // never closes its side. Anything on this computer reaches this port, with the page's key or without: what it goes on
  // sending is not kept.
  let closed = false;
  const close = (code) => {
    if (closed) return;
    closed = true;
    const b = Buffer.alloc(2); b.writeUInt16BE(code); frame(8, b);
    socket.off('data', onData);
    socket.resume(); // (what still comes is dropped)
    socket.end();
    later('wsLinger', 3000, () => socket.destroy()).unref();
  };
  // What the page sends: a close, or a ping (a browser sends no data on it). Frames from it are masked. A frame longer
  // than MAX_IN is nobody's ping: the connection is dropped rather than its bytes gathered here.
  let buf = Buffer.alloc(0);
  const onData = (d) => {
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    for (;;) {
      if (buf.length < 2) return;
      const op = buf[0] & 15;
      let n = buf[1] & 127, at = 2;
      if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); at = 4; }
      else if (n === 127) { if (buf.length < 10) return; n = Number(buf.readBigUInt64BE(2)); at = 10; }
      if (n > MAX_IN) { closed = true; return void socket.destroy(); }
      const masked = buf[1] & 128;
      if (buf.length < at + (masked ? 4 : 0) + n) return;
      const mask = masked ? buf.subarray(at, at + 4) : null;
      const body = Buffer.from(buf.subarray(at + (masked ? 4 : 0), at + (masked ? 4 : 0) + n));
      if (mask) for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
      buf = buf.subarray(at + (masked ? 4 : 0) + n);
      if (op === 8) return close(1000);
      if (op === 9) frame(10, body);
    }
  };
  socket.on('data', onData);
  return { frame, raw, close };
}
