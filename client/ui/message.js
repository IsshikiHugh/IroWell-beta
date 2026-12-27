// A message, as the input holds it and as it goes out: its text, the images and quotes attached to it (each named in
// the text by its number: <p1>, <q1>) and the skills it names. How a message is put together to be sent, and how one
// handed back (taken out of the queue, unsent, rewound) becomes an input's again. No state.
import { h } from './render.js';
import { REF } from './richinput.js';

// In a message's text, the place of an image the user put there (U+FFFC, the object replacement character):
// the server sends the image there (server/daemon.mjs, sendText), and the request card draws it there.
export const OBJ = '\uFFFC';
// What a request is about, in a line: its first line that isn't a quote (else its first), without image marks.
export function requestTitle(text = '') {
  const lines = text.replaceAll(OBJ, '[image]').split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => !l.startsWith('>')) || lines[0]?.replace(/^>\s?/, '') || '';
}
export const isCommand = (text) => /^\/[\w:.-]+(\s|$)/.test((text || '').trim());
// Two texts of an input, one after the other (a blank line between).
export const joinText = (a = '', b = '') => (a.trim() && b.trim() ? `${a.replace(/\s+$/, '')}\n\n${b}` : a.trim() ? a : b);
export const isQuote = (a) => a.quote != null;
export const refLabel = (a) => (isQuote(a) ? 'q' : 'p') + a.n;
export const imagesIn = (list) => list.filter((a) => !isQuote(a));
export function numberAttachments(list) {
  for (const a of list) if (!a.n) a.n = 1 + Math.max(0, ...list.filter((b) => b.n && isQuote(b) === isQuote(a)).map((b) => b.n));
  return list;
}
// Why a message can't go with these images, or null: `max` of them (the server's limit; quotes don't count), and so much
// together (as base64 it has to fit in what the client takes: MAX_BODY, client/main.mjs). (`more`: images still being read,
// { count, bytes })
const MAX_BYTES = 34 << 20;
export function tooManyImages(list, max, more = { count: 0, bytes: 0 }) {
  const images = imagesIn(list);
  if (images.length + more.count > max) return `At most ${max} images per message`;
  return images.reduce((n, a) => n + a.data.length * 3 / 4, more.bytes) > MAX_BYTES ? 'The images of one message can be at most 34 MB together' : null;
}
// Two inputs' attachments as one list, the first's then the second's: the second's are numbered on from the
// first's, and its text (`text`) names them by their new numbers.
export function mergeRefs(first, second, text = '') {
  const out = numberAttachments([...first]), map = new Map();
  for (const a of second) {
    const was = a.n ? refLabel(a) : null;
    const b = { ...a, n: 0 };
    out.push(b);
    numberAttachments(out);
    if (was) map.set(was, refLabel(b));
  }
  return { list: out, text: text.replace(REF, (m, l) => (map.has(l) ? `<${map.get(l)}>` : m)) };
}
export const excerpt = (t, n) => { t = t.replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t; };
// A chip for an attachment named in a text (the input's, a sent request's): `label` (p1, q1) and a quote or an image's src.
export function chipOf(label, { quote, src }) {
  const c = h('span', 'ref ' + (quote != null ? 'ref-q' : 'ref-p'));
  c.append(h('span', 'ref-label', label));
  if (quote != null) { c.append(h('span', 'ref-sum', `“${excerpt(quote, 28)}”`)); c.title = quote.slice(0, 2000); }
  else { const img = h('img'); img.src = src; img.alt = ''; img.loading = 'lazy'; c.append(img); }
  return c;
}
export const mergeSkills = (a = [], b = []) => [...new Map([...a, ...b].map(s => [s.path, s])).values()];
// (a skill is named with $, anywhere in the text; one of IroWell's also as /irowell:<name>, the text's start)
export function mentionedSkills(text, skills) {
  const names = new Set([...text.matchAll(/(?:^|[^\p{L}\p{N}_$])\$([\p{L}\p{N}_:.-]+)/gu)].map(m => m[1]));
  const own = /^\s*\/(irowell:[\p{L}\p{N}_.-]+)(?=\s|$)/u.exec(text);
  if (own) names.add(own[1]);
  return skills.filter(s => names.has(s.name));
}
export const IMAGE_ONLY = 'See the attached image.'; // what an image sent with no text goes with
// The message as it goes out: each reference in the text replaced by what it names, and the attachments the
// text doesn't name before it. A quote on a line of its own becomes a quote block (> lines; code in a fence),
// one inside a sentence a quotation (“…”, or `code`). An image named in the text goes where it is named
// (OBJ marks the place, which the server cuts the text at: server/daemon.mjs, sendText).
export const quoteBlock = (a) => (a.code ? '```\n' + a.quote + '\n```' : a.quote.split('\n').map((l) => (l.trim() ? '> ' + l : '>')).join('\n'));
export const quoteInline = (a) => { const one = a.quote.replace(/\s+/g, ' ').trim(); return a.code ? '`' + one + '`' : `“${one}”`; };
export function composeMessage(text, list) {
  numberAttachments(list);
  const byLabel = new Map(list.map((a) => [refLabel(a), a]));
  const used = new Set(), placed = [];
  let out = text.replace(REF, (m, label, at) => {
    const a = byLabel.get(label);
    if (!a) return m;
    used.add(a);
    if (!isQuote(a)) { placed.push({ media_type: a.media_type, data: a.data, placed: true, label }); return OBJ; }
    const from = text.lastIndexOf('\n', at - 1) + 1, to = text.indexOf('\n', at);
    return text.slice(from, to < 0 ? text.length : to).trim() === m ? quoteBlock(a) : quoteInline(a);
  });
  const rest = list.filter((a) => !used.has(a));
  const blocks = rest.filter(isQuote).map(quoteBlock).join('\n\n');
  if (blocks) {
    const cmd = isCommand(out) && /^[^\n]*/.exec(out)[0]; // (a command stays first: the quotes go under its line)
    out = cmd ? `${cmd}\n\n${blocks}${out.slice(cmd.length)}` : out.trim() ? `${blocks}\n\n${out}` : blocks;
  }
  const images = [...rest.filter((a) => !isQuote(a)).map((a) => ({ media_type: a.media_type, data: a.data, label: refLabel(a) })), ...placed];
  // (with quotes, the request is drawn from what was typed: q1 where Claude got the quote's text)
  const quotes = list.filter(isQuote).map((a) => ({ label: refLabel(a), quote: a.quote, ...(a.code ? { code: true } : {}) }));
  return { text: out, images, shown: quotes.length ? { text, quotes } : undefined };
}
// A message's text and images as they went out, as the input's again: the images back as attachments (those
// placed in the text named there again). Quotes went out as text and come back as text. Attachments of an input
// (they have their url) are taken as they are.
export function fromSent(text = '', images = []) {
  const list = [], placed = [];
  for (const im of images || []) {
    if (im.url || isQuote(im)) { list.push({ ...im }); continue; }
    const a = { media_type: im.media_type, data: im.data, url: `data:${im.media_type};base64,${im.data}`, n: Number(/^p(\d+)$/.exec(im.label || '')?.[1]) || 0 };
    list.push(a);
    if (im.placed) placed.push(a);
  }
  // (numbers kept where they are free: two images can't share one)
  const seen = new Set();
  for (const a of list) { if (a.n && !isQuote(a) && seen.has(a.n)) a.n = 0; if (a.n && !isQuote(a)) seen.add(a.n); }
  numberAttachments(list);
  let k = 0;
  text = text.replace(new RegExp(OBJ, 'g'), () => (placed[k] ? `<${refLabel(placed[k++])}>` : ''));
  return { text, list };
}
// Messages handed back by the server ({ text, images, shown }), as one input: each as it was typed when it
// came with that (`shown`: its text with <q1>, its quotes; its images by their numbers), else as fromSent
// makes it; one after another, a blank line between, numbered on (mergeRefs).
export function fromParts(parts) {
  let acc = { text: '', list: [] };
  for (const p of parts) {
    const one = p.shown ? fromTyped(p.shown, p.images) : fromSent(p.text, p.images);
    if (p.shown == null && p.images?.length && p.text === IMAGE_ONLY) one.text = '';
    const m = mergeRefs(acc.list, one.list, one.text);
    acc = { text: joinText(acc.text, m.text), list: m.list };
  }
  return acc;
}
export function fromTyped(shown, images = []) {
  const n = (label) => Number(label.slice(1)) || 0;
  const list = [
    ...shown.quotes.map((q) => ({ quote: q.quote, ...(q.code ? { code: true } : {}), n: n(q.label) })),
    ...(images || []).filter((im) => im.data).map((im) => ({ media_type: im.media_type, data: im.data, url: `data:${im.media_type};base64,${im.data}`, n: n(im.label || '') })),
  ];
  const seen = new Set(list.map(refLabel));
  // (a picture that didn't come back, e.g. the rewound message's, which stays in the log: its name goes too)
  return { text: shown.text.replace(REF, (m, l) => (seen.has(l) ? m : '')), list: numberAttachments(list) };
}
