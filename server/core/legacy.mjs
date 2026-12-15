// What an IroWell from before Codex followed the contract left, read the contract's way. Nothing here is written back in
// the old form, and nothing old is deleted (an older daemon may still be finishing its sessions).
//   migrate.settings(settings)  its default model, effort and permissions for new Codex sessions (codexDefaults)
//   migrate.records(dir)        the records of its Codex sessions (codex/<home>/threads), once each, as the core's
//   handoverOf(m)               a Codex session an older daemon hands over, as the core takes one
//   relay()                     the events of a retiring older daemon's Codex sessions, as the core's: { event } or
//                               { partial } each; and toOld(cmd, session): a command of the page's, as that daemon takes it
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { deltaOf, itemEvent, picture, profileId, readEvents, requestOf, startedBy, turnEnd } from '../engines/codex/translate.mjs';

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const some = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ''));
// The access a Codex session had: its permission profile, and whether Codex's reviewer answered for it.
const accessOf = (permissions, reviewer) => (permissions ? { profile: profileId(permissions, reviewer) } : undefined);
const settingsOf = (r) => some({ model: r.model, effort: r.effort, access: accessOf(r.permissions, r.approvalsReviewer) });

export const migrate = {
  settings(settings) {
    const old = settings.codexDefaults;
    delete settings.codexDefaults;
    if (!old || typeof old !== 'object' || settings.engineDefaults?.codex) return;
    const now = settingsOf(old);
    if (Object.keys(now).length) settings.engineDefaults = { ...settings.engineDefaults, codex: now };
  },
  // (the core's record of a session: core/index.mjs, recordFile; whose subagent a thread is: engines/codex, subagents.json)
  records(dir) {
    let homes = [];
    try { homes = fs.readdirSync(path.join(dir, 'codex')); } catch { return; }
    const to = path.join(dir, 'sessions', 'codex'), tree = path.join(dir, 'engines', 'codex', 'subagents.json');
    const subagents = readJson(tree) || {};
    let more = false;
    for (const home of homes) {
      let files = [];
      const from = path.join(dir, 'codex', home, 'threads');
      try { files = fs.readdirSync(from).filter((f) => f.endsWith('.json')); } catch { continue; }
      for (const f of files) {
        const r = readJson(path.join(from, f)), id = r?.nativeSessionId;
        if (!id) continue;
        for (const child of r.subagents || []) if (!subagents[child]) { subagents[child] = id; more = true; }
        const file = path.join(to, `${createHash('sha256').update(id).digest('hex').slice(0, 32)}.json`);
        if (fs.existsSync(file)) continue;
        const settings = settingsOf(r);
        fs.mkdirSync(to, { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ engine: 'codex', id, cwd: r.cwd, title: r.title, color: r.color || null, t: r.t, ...(r.hidden ? { hidden: true } : {}), ...(r.managed ? {} : { foreign: true }),
          ...(Object.keys(settings).length ? { settings } : {}), ...(r.outbox?.length ? { outbox: r.outbox } : {}) }), { mode: 0o600 });
      }
    }
    if (more) { fs.mkdirSync(path.dirname(tree), { recursive: true }); fs.writeFileSync(tree, JSON.stringify(subagents), { mode: 0o600 }); }
  },
};

export const handoverOf = (m) => (m.engine === 'codex' && !m.settings ? { ...m, settings: settingsOf(m) } : m);

// The page's commands that an older daemon calls otherwise, for a Codex session still on it.
export function toOld(cmd, asks) {
  switch (cmd.type) {
    case 'answer': {
      const a = asks.get(cmd.rid);
      if (!a) return cmd;
      return { type: 'approve', sid: cmd.sid, rid: cmd.rid, result: a.reply({ choice: cmd.choice, answers: cmd.answers }) };
    }
    case 'choose': return cmd.model !== undefined ? { type: 'setModel', sid: cmd.sid, model: cmd.model } : { type: 'setEffort', sid: cmd.sid, effort: cmd.effort };
    case 'setAccess': {
      const id = cmd.access?.profile, review = id === 'auto-review';
      return { type: 'setPermissions', sid: cmd.sid, permissions: review ? ':workspace' : id, approvalsReviewer: review ? 'auto_review' : null };
    }
    case 'rewind': return { type: 'rewind', sid: cmd.sid, turnId: cmd.turn, confirmConversationOnly: true };
    default: return cmd;
  }
}

// Of each session: its folder, the turn that runs and its items, its requests, and what it has chosen.
export function relay() {
  const of = new Map();
  const at = (sid) => of.get(sid) || of.set(sid, { cwd: '', run: null, items: new Map(), asks: new Map(), choice: {}, reported: false }).get(sid);
  const ev = (e, base, more = {}) => ({ event: { ...base, kind: 'ev', ev: e, ...more } });
  function begin(S, base, turn, by, uuid) {
    S.run = { id: turn, of: uuid };
    return ev({ type: 'turn.start', turn, by, at: Date.now() }, base, uuid ? { of: uuid } : {});
  }
  function item(S, base, i, phase, cut = false) {
    if (i.type === 'userMessage' && (S.run?.of || S.reported)) return [];
    const own = S.items.get(i.id) || { told: false, done: false };
    if (own.done) return [];
    const e = itemEvent(i, { turn: S.run.id, phase: phase === 'start' && own.told ? 'update' : phase, cwd: S.cwd, time: Date.now(), image: picture, cut });
    if (!e) return [];
    S.items.set(i.id, { told: own.told || e.type === 'item', done: e.type !== 'item' || e.phase === 'end', i });
    if (e.images) delete e.images; // (the pictures stay with the older daemon's log)
    return [ev(e, base)];
  }
  function from(e) {
    const { kind, ...base } = e, S = at(e.sid), out = [];
    const ofBase = { sid: e.sid, engine: 'codex', nativeSessionId: e.nativeSessionId };
    switch (kind) {
      case 'created': {
        S.cwd = e.cwd || S.cwd;
        S.choice = some({ model: e.modelChoice, effort: e.effortChoice, access: accessOf(e.permissions, e.approvalsReviewer) });
        const { model, modelChoice, effort, effortChoice, permissions, approvalsReviewer, historyMode, fromUi, ...rest } = base;
        return [{ event: { kind, ...rest, choice: S.choice } }];
      }
      case 'init': {
        const { model, effort, permissionLabel, nativePermissions, effectiveReviewer, historyMode, ...rest } = base;
        const settings = some({ model, effort, access: accessOf(nativePermissions, effectiveReviewer) });
        return [{ event: { kind, ...rest } }, ...(Object.keys(settings).length ? [ev({ type: 'settings', settings }, ofBase)] : [])];
      }
      case 'meta': {
        const { model, effort, permissions, approvalsReviewer, ...rest } = base;
        if (model !== undefined) S.choice = some({ ...S.choice, model, effort: undefined });
        if (effort !== undefined && model === undefined) S.choice = some({ ...S.choice, effort });
        if (permissions !== undefined) S.choice = some({ ...S.choice, access: accessOf(permissions, approvalsReviewer) });
        const changed = [model, effort, permissions].some((x) => x !== undefined);
        return [{ event: { kind, ...rest, ...(changed ? { choice: S.choice } : {}) } }];
      }
      case 'notify': S.reported = true; return [{ event: e }];
      case 'codex_history': case 'codex_reset':
        S.run = null; S.items.clear();
        return readEvents(e.turns || [], { cwd: S.cwd, image: picture }).map((x) => ev(x, ofBase, { past: true }));
      case 'codex_bind_turn': return [begin(S, ofBase, e.turnId, 'user', e.uuid)];
      case 'codex_item': {
        if (!e.turnId) return [];
        if (S.run?.id !== e.turnId) out.push(begin(S, ofBase, e.turnId, e.item.type === 'userMessage' || e.item.type === 'contextCompaction' ? 'user' : 'self'));
        return [...out, ...item(S, ofBase, e.item, e.completed || e.item.type === 'userMessage' ? 'end' : 'start')];
      }
      case 'codex_delta': {
        const d = deltaOf(e.method, e), own = S.items.get(e.itemId);
        return d?.text && own?.told && !own.done ? [{ partial: { sid: e.sid, op: 'text', item: e.itemId, of: d.of, text: d.text } }] : [];
      }
      case 'codex_turn': {
        const t = e.turn;
        if (S.run?.id !== t.id) out.push(begin(S, ofBase, t.id, startedBy(t)));
        const cut = t.status !== 'completed';
        for (const i of t.items || []) out.push(...item(S, ofBase, i, 'end', cut));
        for (const own of S.items.values()) if (own.told && !own.done) out.push(...item(S, ofBase, own.i, 'end', cut));
        for (const id of S.asks.keys()) out.push(ev({ type: 'ask.done', id, how: 'gone' }, ofBase));
        S.asks.clear(); S.items.clear(); S.run = null; S.reported = false;
        return [...out, ev(turnEnd(t, { time: Date.now() }), ofBase)];
      }
      case 'codex_approval': {
        const r = requestOf(e.method, e.params);
        if (!r) return [];
        S.asks.set(e.rid, r);
        return [ev({ type: 'ask', id: e.rid, ...(S.run ? { turn: S.run.id } : {}), ...(S.items.get(e.params.itemId)?.told ? { item: e.params.itemId } : {}), ...r.ask }, ofBase)];
      }
      case 'codex_approval_done': {
        if (!S.asks.delete(e.rid)) return [];
        return [ev({ type: 'ask.done', id: e.rid, how: e.cancelled === false ? 'answered' : 'gone' }, ofBase)];
      }
      case 'codex_progress': case 'codex_diff': return [];
      default: return [{ event: e }];
    }
  }
  return {
    // (`e`: an event of the older daemon's, `kind` and all, without its type and seq)
    from: (e) => (e.engine === 'codex' ? from(e) : [{ event: e }]),
    toOld: (cmd) => toOld(cmd, at(cmd.sid).asks),
    forget: (sid) => of.delete(sid),
  };
}
