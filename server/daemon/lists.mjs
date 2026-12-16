// The progress and to-do lists saved for each conversation.
import path from "node:path";
import { readJson } from "../shared.mjs";
import fs from "node:fs";

export function createLists(context) {
  const { writeJson, partial, scriptSession } = context;

  // ---- progress lists: what a long task has to do and has done, kept by the session and the user together ----
  // One per conversation (progress/<the engine's id for it>.json). The session starts it through the
  // irowell:progress skill (skills/progress/progress.mjs → `progressCli`); from then on the page shows it at
  // the foot of the rail, and the user edits it there (`progressEdit`). Every change is logged with who made
  // it. `seen` is the last log entry the session has been shown: what the user changed after it goes out with the
  // next thing the session reads, which is the script's output or the user's next message (a note with it: turnNotes).
  // Ending a list (the user's End, or the session's `end` once the user said yes) empties and hides it; the
  // log keeps what it held, and the session's next `add` starts a new one.
  // The file is the only state, so a session still on the previous daemon shares it (see "rolling updates").
  // A conversation's file in `dir`, by the engine's id for it (one of another form is no session's).
  const sessionFile = (dir) => (id) => {
    if (typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id)) throw new Error('No such session');
    return path.join(dir, `${id}.json`);
  };
  const PROGRESS_DIR = path.join(context.DIR, 'progress');
  const PROGRESS_STATES = ['todo', 'doing', 'done'];
  const PROGRESS_MAX = 200, PROGRESS_LOG = 300; // items in a list; log entries kept
  const progressFile = sessionFile(PROGRESS_DIR);
  const progressView = (list) => (list && !list.ended ? { items: list.items } : null);
  // One change to a list by 'user' or 'agent', then saved and shown on every page. Throws on a change that
  // can't be made (nothing is saved then).
  //   { op: 'add', texts, after }   after: the id it goes below (0: the top; left out: the end)
  //   { op: 'state', ids, state }   todo | doing | done
  //   { op: 'edit', item, text }   (`item`: an item's id; `id` is the command's own)
  //   { op: 'remove', ids }
  //   { op: 'move', item, after }
  //   { op: 'end' }   the task is over: the list empties and is no longer shown
  function changeProgress(id, by, cmd, { create = false } = {}) {
    const file = progressFile(id);
    const list = readJson(file, null) || (create ? { items: [], next: 1, n: 0, seen: 0, log: [] } : null);
    if (list?.ended && create) delete list.ended; // (a new list: its log goes on from the last one's)
    if (!list || list.ended) throw new Error('This session has no progress list');
    const at = Date.now();
    const note = (e) => list.log.push({ n: ++list.n, at, by, ...e });
    if (cmd.op === 'end') {
      note({ op: 'end', items: list.items.map(({ id, text, state }) => ({ id, text, state })) });
      list.items = [];
      list.ended = true;
    } else changeItems(list, cmd, note, 'A progress list');
    list.log = list.log.slice(-PROGRESS_LOG);
    fs.mkdirSync(PROGRESS_DIR, { recursive: true });
    writeJson(file, list);
    partial('', { op: 'progress', nativeSessionId: id, list: progressView(list) });
    return list;
  }
  // One change to a list's items (a progress list's or a to-do list's): add, state, edit, remove or move, as
  // above. `note(entry)`: what changed, for a list that keeps a log. `name`: the list, for an error.
  function changeItems(list, cmd, note, name) {
    const item = (x) => {
      const it = list.items.find((i) => i.id === Number(x));
      if (!it) throw new Error(`The list has no item ${x}`);
      return it;
    };
    const textOf = (t) => {
      t = String(t ?? '').replace(/\s+/g, ' ').trim();
      if (!t) throw new Error('An item needs some text');
      return t.slice(0, 500);
    };
    // Where an item goes: below item `after`, at the top (0), or at the end (null).
    const spot = (after) => (after == null ? list.items.length : Number(after) === 0 ? 0 : list.items.indexOf(item(after)) + 1);
    // (each item once, however often its id is named)
    const ids = () => { if (!Array.isArray(cmd.ids) || !cmd.ids.length) throw new Error('Which item?'); return [...new Set(cmd.ids.map(item))]; };
    if (cmd.op === 'add') {
      const texts = (Array.isArray(cmd.texts) ? cmd.texts : []).map(textOf);
      if (!texts.length) throw new Error('An item needs some text');
      if (list.items.length + texts.length > PROGRESS_MAX) throw new Error(`${name} holds at most ${PROGRESS_MAX} items`);
      let i = spot(cmd.after);
      for (const text of texts) {
        const it = { id: list.next++, text, state: 'todo' };
        note({ op: 'add', id: it.id, text, after: list.items[i - 1]?.id ?? 0 });
        list.items.splice(i++, 0, it);
      }
    } else if (cmd.op === 'state') {
      if (!PROGRESS_STATES.includes(cmd.state)) throw new Error(`A state is one of ${PROGRESS_STATES.join(', ')}`);
      for (const it of ids()) {
        if (it.state === cmd.state) continue;
        note({ op: 'state', id: it.id, text: it.text, from: it.state, to: cmd.state });
        it.state = cmd.state;
      }
    } else if (cmd.op === 'edit') {
      const it = item(cmd.item), text = textOf(cmd.text);
      if (it.text !== text) { note({ op: 'edit', id: it.id, from: it.text, to: text }); it.text = text; }
    } else if (cmd.op === 'remove') {
      for (const it of ids()) {
        note({ op: 'remove', id: it.id, text: it.text, state: it.state });
        list.items.splice(list.items.indexOf(it), 1);
      }
    } else if (cmd.op === 'move') {
      const it = item(cmd.item);
      if (Number(cmd.after) === it.id) throw new Error('An item can\'t go below itself');
      const from = list.items.indexOf(it);
      list.items.splice(from, 1);
      const to = spot(cmd.after ?? 0);
      list.items.splice(to, 0, it);
      if (to !== from) note({ op: 'move', id: it.id, text: it.text, after: list.items[to - 1]?.id ?? 0 });
    } else throw new Error(`Unknown change: ${cmd.op}`);
  }
  // ---- as the session reads it
  const PROGRESS_MARK = { todo: '[ ]', doing: '[~]', done: '[x]' };
  const pad2 = (x) => String(x).padStart(2, '0');
  const progressTime = (t) => { const d = new Date(t); return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
  const progressWhere = (after) => (after ? `below ${after}` : 'at the top');
  const PROGRESS_SAYS = {
    add: (e) => `added ${e.id} ${JSON.stringify(e.text)} ${progressWhere(e.after)}`,
    state: (e) => `marked ${e.id} ${e.to} (was ${e.from}): ${JSON.stringify(e.text)}`,
    edit: (e) => `reworded ${e.id}: ${JSON.stringify(e.from)} -> ${JSON.stringify(e.to)}`,
    remove: (e) => `removed ${e.id} (was ${e.state}): ${JSON.stringify(e.text)}`,
    move: (e) => `moved ${e.id} ${progressWhere(e.after)}: ${JSON.stringify(e.text)}`,
    end: (e) => `ended the list (${e.items.filter((i) => i.state === 'done').length} of ${e.items.length} done)`,
  };
  function progressLines(list) {
    if (list.ended) return ['Progress list: ended. `add` starts a new one.'];
    if (!list.items.length) return ['Progress list: empty'];
    const done = list.items.filter((i) => i.state === 'done').length, w = String(Math.max(...list.items.map((i) => i.id))).length;
    return [`Progress list (${done} of ${list.items.length} done)`, ...list.items.map((i) => `  ${String(i.id).padStart(w)} ${PROGRESS_MARK[i.state]} ${i.text}`),
      // (the list stays until someone ends it; the session asks first, see the skill)
      ...(done === list.items.length ? ['', 'Every item is done. Once the user has nothing more to add or change, ask them whether to end the list; run `end` only after they say yes.'] : [])];
  }
  // The user's changes that the session has not been shown yet, as lines; they count as shown from here on.
  function takeProgressNews(id, list = readJson(progressFile(id), null)) {
    const news = list ? list.log.filter((e) => e.by === 'user' && e.n > list.seen) : [];
    if (!list || list.seen === list.n) return [];
    list.seen = list.n;
    writeJson(progressFile(id), list);
    return news.map((e) => `  ${progressTime(e.at)}  ${PROGRESS_SAYS[e.op](e)}`);
  }
  // The list with the user's changes since the session last read it: what the script prints after every command.
  function progressText(id, list) {
    const news = takeProgressNews(id, list);
    return [...progressLines(list), ...(news.length ? ['', 'The user changed the list since you last read it:', ...news] : [])].join('\n');
  }
  // The same for the user's next message, when they changed the list meanwhile (a note that goes with it: turnNotes); ''
  // when they didn't.
  function progressNews(id) {
    try {
      const list = readJson(progressFile(id), null), news = takeProgressNews(id, list);
      if (!news.length) return '';
      return ['The user changed this session\'s progress list (the irowell:progress skill) since you last read it:', ...news, '', ...progressLines(list)].join('\n');
    } catch (e) {
      context.log('progress list', id, e.message);
      return '';
    }
  }
  Object.assign(context.handlers, {
    // The page: a session's list (null until the session has started one), and the user's change to it.
    progress(c, { nativeSessionId }) { return progressView(readJson(progressFile(nativeSessionId), null)); },
    progressEdit(c, { nativeSessionId, ...cmd }) { return progressView(changeProgress(nativeSessionId, 'user', cmd)); },
    // The session's own script. `show` and `log` change nothing; an `add` starts the list.
    progressCli(c, { env, ...cmd }) {
      const session = scriptSession(env);
      const file = progressFile(session);
      if (cmd.op === 'show' || cmd.op === 'log') {
        const list = readJson(file, null);
        if (!list) return { text: 'This session has no progress list yet: `add` starts one.' };
        if (cmd.op === 'show') return { text: progressText(session, list) };
        return { text: list.log.map((e) => `${progressTime(e.at)}  ${e.by === 'user' ? 'user ' : 'you  '} ${PROGRESS_SAYS[e.op](e)}`).join('\n') || 'Nothing has changed yet.' };
      }
      return { text: progressText(session, changeProgress(session, 'agent', cmd, { create: cmd.op === 'add' })) };
    },
  });

  // ---- to-do lists: the user's own notes for a session, which the session never sees ----
  // One per conversation (todo/<the engine's id for it>.json), shown in the rail's Todo tab (ui/todo.js) and
  // written only from the page: no skill, no note, nothing in what the session reads. Items as in a progress list
  // (changeItems), without a log.
  const TODO_DIR = path.join(context.DIR, 'todo');
  const todoFile = sessionFile(TODO_DIR);
  Object.assign(context.handlers, {
    todo(c, { nativeSessionId }) { return { items: readJson(todoFile(nativeSessionId), null)?.items ?? [] }; },
    todoEdit(c, { nativeSessionId, ...cmd }) {
      const file = todoFile(nativeSessionId), list = readJson(file, null) || { items: [], next: 1 };
      changeItems(list, cmd, () => {}, 'A to-do list');
      fs.mkdirSync(TODO_DIR, { recursive: true });
      writeJson(file, list);
      partial('', { op: 'todo', nativeSessionId, list: { items: list.items } });
      return { items: list.items };
    },
  });

  return {
    progressNews,
    get sessionFile() { return sessionFile; }
  };
}
