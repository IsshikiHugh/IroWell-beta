// ---- /btw threads ----
// btw.json is shared with the other daemon of an update (see "rolling updates"): while a session is still on
// the previous daemon, its threads change there. So a save writes only its own thread into the file as it is
// now, and a thread not in use here (no process, no question running) is read from the file again when it is
// asked or listed.
// This owns the threads (btw.json, and those in use here). Given: the core (whose engine answers) and its table of
// sessions, and partial (the pages).
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readJson } from '../shared.mjs';
import { alive, log, nativeOf, updateJson } from './util.mjs';

export function createBtw({ DIR, core, sessions, partial }) {
  const BTW_FILE = path.join(DIR, 'btw.json');
  // bid -> { bid, claudeSessionId, engine, cwd, created, messages: [{ role, text }], busy }: `claudeSessionId` is the
  // engine's id for the conversation (so named in btw.json from before other engines; one without `engine` is Claude's).
  const btwThreads = new Map(readJson(BTW_FILE, []).filter((t) => t?.bid).map((t) => [t.bid, t]));
  function saveBtw(t) {
    const { bid, claudeSessionId, cwd, created, messages, engine } = t;
    updateJson(BTW_FILE, [], (saved) => {
      const all = new Map(saved.map((x) => [x.bid, x])); // the other threads stay as saved (by either daemon)
      all.set(bid, { bid, claudeSessionId, cwd, created, messages, ...(engine ? { engine } : {}) });
      return [...all.values()].sort((a, b) => b.created - a.created).slice(0, 300);
    });
  }
  // The thread as the file has it (`saved`), unless it is in use here.
  function btwFresh(saved) {
    const here = btwThreads.get(saved.bid);
    if (here?.busy) return here;
    if (here) return Object.assign(here, saved);
    btwThreads.set(saved.bid, saved);
    return saved;
  }
  function btwThread(bid) {
    const saved = readJson(BTW_FILE, []).find((x) => x.bid === bid);
    return saved ? btwFresh(saved) : btwThreads.get(bid);
  }
  // A conversation's id the page sent, else null.
  const btwSessionId = (id) => (typeof id === 'string' && /^[\w-]{8,64}$/.test(id) ? id : null);

  // Each question is the engine's (core.side): it answers from the conversation as it is, a question at a time, each
  // with the thread's earlier questions and answers in the prompt. Claude's starts a fork of the conversation for it, as
  // the session itself runs, tools and all (so the API serves the conversation from its cache) but every tool refused.
  function btwAsk(t, text) {
    const out = (p) => partial(t.sid, { bid: t.bid, ...p });
    const engine = t.engine || 'claude';
    // (the live copy of the session first: one whose engine ended is still listed before its reattached copy)
    const same = (x) => x.engine === engine && nativeOf(x) === t.claudeSessionId;
    t.sid = ([...sessions.values()].find((x) => same(x) && alive(x)) || [...sessions.values()].find((x) => same(x) && !x.closed))?.id || t.sid;
    const PREFIX = '(Side question. Answer briefly from what you already know in this conversation; do not use tools: none runs here.)\n\n';
    const earlier = t.messages.slice(0, -1);
    const recap = earlier.length
      ? 'Earlier in this side discussion:\n' + earlier.map((m) => `${m.role === 'user' ? 'Q' : 'A'}: ${m.text}`).join('\n') + '\n\nNext question: '
      : '';
    const s = sessions.get(t.sid);
    core.side(s && same(s) ? s : null, PREFIX + recap + text, (x) => out({ op: 'btw', text: x })).then((answer) => {
      if (!String(answer ?? '').trim()) throw new Error('No answer came back: ask again'); // (no empty answer in the thread)
      return answer;
    }).then((answer) => {
      t.messages.push({ role: 'assistant', text: answer, at: Date.now() });
      t.busy = false;
      saveBtw(t);
      out({ op: 'btw-done', text: answer });
    }, (e) => {
      log(`[btw ${t.bid}] failed`, e?.message || e);
      t.busy = false;
      t.messages.pop(); // the question never got an answer; let it be asked again
      saveBtw(t);
      out({ op: 'btw-done', error: String(e?.message || e) });
    });
  }
  const btwBusy = (s) => [...btwThreads.values()].some((t) => t.busy && (!s || (t.claudeSessionId && t.claudeSessionId === nativeOf(s) && (t.engine || 'claude') === s.engine)));

  const handlers = {
    // /btw: side conversations on a throwaway fork of the session (no tools, never saved as a session),
    // so they can run while the main turn is busy and never show up in it. Follow-ups continue the thread.
    // A detached conversation is not asked about (its threads can still be read: btwList).
    btw(c, { sid, text, bid }) {
      const s = sessions.get(sid);
      if (!s || s.closed || !alive(s)) throw new Error('Reattach this conversation to ask about it');
      const id = nativeOf(s);
      if (!id) throw new Error('/btw needs a conversation to ask about: send a message first');
      if (typeof text !== 'string' || !text.trim()) throw new Error('Usage: /btw <question>');
      let t = bid && btwThread(bid);
      if (bid && !t) throw new Error('That side thread is gone');
      if (!t) {
        t = { bid: randomUUID().slice(0, 8), sid: s.id, claudeSessionId: id, engine: s.engine, cwd: s.cwd, created: Date.now(), messages: [] };
        btwThreads.set(t.bid, t);
      }
      if (t.busy) throw new Error('Still answering the previous question');
      t.messages.push({ role: 'user', text, at: Date.now() });
      t.busy = true;
      saveBtw(t);
      btwAsk(t, text);
      return { bid: t.bid };
    },
    btwList(c, { sid, nativeSessionId }) {
      const id = (sessions.get(sid) && nativeOf(sessions.get(sid))) || btwSessionId(nativeSessionId);
      if (id) for (const t of readJson(BTW_FILE, [])) if (t.claudeSessionId === id) btwFresh(t); // (some may be from the other daemon)
      return [...btwThreads.values()]
        .filter((t) => id && t.claudeSessionId === id)
        .sort((a, b) => b.created - a.created)
        .map(({ bid, created, messages, busy }) => ({ bid, created, messages, busy: !!busy }));
    },
  };

  return { busy: btwBusy, handlers };
}
