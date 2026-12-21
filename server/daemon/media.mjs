// ---- images of sent messages: media/<sha1>, named by the event log (pruned once nothing names them) ----
// This owns media/ and its pruning. Given: the event log (what names an image: eachEvent), retiring() and exiting().
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { log } from './util.mjs';
import { every } from '../shared.mjs';

export function createMedia({ DIR, eachEvent, retiring, exiting }) {
  const MEDIA_DIR = path.join(DIR, 'media');
  const MEDIA_REF = /^[0-9a-f]{40}$/;
  // { ref } once on disk; the image itself in the event when it can't be written (a full disk, say).
  function saveMedia(im) {
    const bytes = Buffer.from(im.data, 'base64');
    const ref = createHash('sha1').update(bytes).digest('hex');
    try {
      fs.mkdirSync(MEDIA_DIR, { recursive: true });
      fs.writeFileSync(path.join(MEDIA_DIR, ref), bytes, { flag: 'wx' });
    } catch (e) {
      if (e.code !== 'EEXIST') { log('cannot save an image', e.message); return { data: im.data }; }
      try { const now = new Date(); fs.utimesSync(path.join(MEDIA_DIR, ref), now, now); } catch {} // (in use again: not pruned)
    }
    return { ref };
  }
  // Files no event names any more (their session was trimmed from the log, archived, or the daemon restarted).
  // Only the main daemon prunes: a retiring one doesn't know the images of the sessions that moved on, and a
  // file younger than MEDIA_GRACE is kept (it may belong to a message still on its way into the log).
  const MEDIA_GRACE = 15 * 60e3;
  function pruneMedia() {
    if (retiring() || exiting()) return;
    const used = new Set();
    // (a message sent here, or one read again from its conversation)
    for (const e of eachEvent()) for (const im of (e.kind === 'user_text' ? e : e.kind === 'ev' && e.ev.kind === 'user' ? e.ev : {}).images || []) if (im.ref) used.add(im.ref);
    let names = [];
    try { names = fs.readdirSync(MEDIA_DIR); } catch { return; }
    for (const n of names) {
      if (!MEDIA_REF.test(n) || used.has(n)) continue;
      try { if (Date.now() - fs.statSync(path.join(MEDIA_DIR, n)).mtimeMs > MEDIA_GRACE) fs.rmSync(path.join(MEDIA_DIR, n), { force: true }); } catch {}
    }
  }
  every('pruneMedia', 10 * 60e3, pruneMedia).unref();

  const handlers = {
    // An image of a sent message, by the ref its event names (base64).
    media(c, { ref }) {
      if (!MEDIA_REF.test(String(ref))) throw new Error('No such image');
      try { return { data: fs.readFileSync(path.join(MEDIA_DIR, ref)).toString('base64') }; } catch { throw new Error('That image is gone'); }
    },
  };

  return { save: saveMedia, handlers };
}
