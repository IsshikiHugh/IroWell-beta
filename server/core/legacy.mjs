// What an IroWell from before its engines followed the contract left, read the contract's way. Nothing here is written
// back in the old form, and nothing old is deleted (an older daemon may still be finishing its sessions).
//   migrate.settings(settings)  the defaults of new sessions: Claude's (defaults) and Codex's (codexDefaults)
//   migrate.records(dir)        the records of its sessions, once each, as the core's: Codex's (codex/<home>/threads),
//                               Claude's (the sidebar's recent.json, with archived.json and colors.json)
//   handoverOf(m)               a session an older daemon hands over, as the core takes one (null: it can't be)
//   relay()                     the events of a retiring older daemon's sessions, as the core's: { event } or { partial }
//                               each; and toOld(cmd): a command of the page's, as that daemon takes it (each by its protocol)
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { deltaOf, itemEvent, picture, profileId, readEvents, requestOf, startedBy, turnEnd } from '../engines/codex/translate.mjs';
import { byOf, createReader, endOf, limitNotice, tokensOf } from '../engines/claude/translate.mjs';

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const some = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ''));
// The access a Codex session had: its permission profile, and whether Codex's reviewer answered for it.
const accessOf = (permissions, reviewer) => (permissions ? { profile: profileId(permissions, reviewer) } : undefined);
const settingsOf = (r) => some({ model: r.model, effort: r.effort, access: accessOf(r.permissions, r.approvalsReviewer) });

// Claude's: its model, effort and permission mode (plan mode, no longer offered, is the default one).
const claudeSettingsOf = (r) => some({ model: r.model, effort: r.effort, access: r.mode && r.mode !== 'plan' ? { mode: r.mode } : undefined });
const recordFile = (dir, engine, id) => path.join(dir, 'sessions', engine, `${createHash('sha256').update(id).digest('hex').slice(0, 32)}.json`);

export const migrate = {
  settings(settings) {
    const old = settings.codexDefaults, claude = settings.defaults;
    delete settings.codexDefaults;
    delete settings.defaults;
    const add = (engine, now) => { if (!settings.engineDefaults?.[engine] && Object.keys(now).length) settings.engineDefaults = { ...settings.engineDefaults, [engine]: now }; };
    if (old && typeof old === 'object') add('codex', settingsOf(old));
    if (claude && typeof claude === 'object') add('claude', claudeSettingsOf(claude));
  },
  // (the core's record of a session: core/index.mjs, recordFile; whose subagent a thread is: engines/codex, subagents.json)
  records(dir) {
    claudeRecords(dir);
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

// The sidebar's Claude sessions of before: { folder: [{ id, title, t }] }, the newest first. Archived ones are out of it.
function claudeRecords(dir) {
  const recent = readJson(path.join(dir, 'recent.json')), colors = readJson(path.join(dir, 'colors.json')) || {};
  const archived = new Set(readJson(path.join(dir, 'archived.json')) || []);
  if (!recent || typeof recent !== 'object' || Array.isArray(recent)) return;
  for (const [cwd, list] of Object.entries(recent)) {
    for (const x of Array.isArray(list) ? list : []) {
      if (typeof x?.id !== 'string' || !x.id) continue;
      const file = recordFile(dir, 'claude', x.id);
      if (fs.existsSync(file)) continue;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ engine: 'claude', id: x.id, cwd, title: x.title || 'Session', color: colors[x.id] || null, t: x.t || 0, ...(archived.has(x.id) ? { hidden: true } : {}) }), { mode: 0o600 });
    }
  }
}

export function handoverOf(m) {
  if (m.engine === 'codex') return m.settings ? m : { ...m, settings: settingsOf(m) };
  if (m.engine && m.engine !== 'claude') return m;
  if (m.nativeSessionId && m.settings) return m; // (from a daemon that follows the contract)
  // A Claude session of an older daemon. A branch nobody has written to yet has no conversation of its own to go on with.
  if (!m.claudeSessionId || m.own) return null;
  return { engine: 'claude', nativeSessionId: m.claudeSessionId, cwd: m.cwd, title: m.title, color: m.color || null, settings: claudeSettingsOf(m), sid: m.sid };
}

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

// The same for a Claude session (`asks`: what each of its open requests asked).
function toOldClaude(cmd, asks) {
  const id = { ...(cmd.nativeSessionId ? { claudeSessionId: cmd.nativeSessionId } : {}) };
  switch (cmd.type) {
    case 'answer': {
      const a = asks.get(cmd.rid);
      if (cmd.choice === 'deny' || cmd.choice === 'skip' || !a) return { type: 'approve', sid: cmd.sid, rid: cmd.rid, allow: false, ...(cmd.reason ? { message: cmd.reason } : {}) };
      if (a.kind !== 'question') return { type: 'approve', sid: cmd.sid, rid: cmd.rid, allow: true, ...(cmd.choice === 'always' ? { always: true } : {}) };
      const answers = {};
      for (const q of a.questions) { const got = cmd.answers?.[q.id]; if (got != null) answers[q.text] = [].concat(got).join(', '); }
      return { type: 'approve', sid: cmd.sid, rid: cmd.rid, allow: true, answers };
    }
    case 'choose': return cmd.model !== undefined ? { type: 'setModel', sid: cmd.sid, model: cmd.model } : { type: 'setEffort', sid: cmd.sid, effort: cmd.effort };
    case 'setAccess': return { type: 'setMode', sid: cmd.sid, mode: cmd.access?.mode };
    case 'rewind': return { type: 'rewind', sid: cmd.sid, uuid: cmd.turn };
    case 'rename': case 'setColor': case 'archive': return { ...cmd, ...id };
    default: return cmd;
  }
}

// An older daemon's Claude session, as the core shows one: the conversation's messages as they came (`msg`), read as its
// engine reads them now; a turn begins at its first answer (a message's, if one was sent: the turn is the message's uuid).
function claudeRelay() {
  const of = new Map();
  const at = (sid) => of.get(sid) || of.set(sid, { run: null, sent: null, reader: createReader(), asks: new Map() }).get(sid);
  const ev = (e, base, more = {}) => ({ event: { ...base, kind: 'ev', ev: e, ...more } });
  const notice = (S, base, n) => (n ? [ev({ type: 'notice', ...n, at: Date.now(), ...(S.run ? { turn: S.run } : {}) }, base)] : []);
  function begin(S, base, by) {
    const of_ = by === 'user' ? S.sent : null;
    S.run = of_ || randomUUID();
    S.sent = null;
    return ev({ type: 'turn.start', turn: S.run, by, at: Date.now() }, base, of_ ? { of: of_ } : {});
  }
  const running = (S, base) => (S.run ? [] : [begin(S, base, S.sent ? 'user' : 'self')]);
  const mode = (m) => (m ? { access: { mode: m } } : {});
  function from(e) {
    const { kind, ...base } = e, S = at(e.sid);
    const id = e.nativeSessionId || e.claudeSessionId;
    const ofBase = { sid: e.sid, engine: 'claude', ...(id ? { nativeSessionId: id } : {}) };
    const plain = (rest) => [{ event: { ...rest, engine: 'claude', ...(id ? { nativeSessionId: id } : {}) } }];
    switch (kind) {
      case 'created': {
        const { model, mode: m, effort, claudeSessionId, fromUi, ...rest } = base;
        return plain({ kind, ...rest, choice: some({ model, effort, ...mode(m) }) });
      }
      case 'init': {
        const { model, mode: m, claudeSessionId, ...rest } = base;
        const settings = some({ model, ...mode(m) });
        return [...plain({ kind, ...rest }), ...(Object.keys(settings).length ? [ev({ type: 'settings', settings }, ofBase)] : [])];
      }
      case 'meta': {
        const { model, mode: m, effort, claudeSessionId, ...rest } = base;
        const settings = some({ model, effort, ...mode(m) });
        const other = Object.keys(rest).some((k) => !['sid', 'ts', 'engine', 'nativeSessionId'].includes(k)); // (a title, a colour)
        return [...(other ? plain({ kind, ...rest }) : []), ...(Object.keys(settings).length ? [ev({ type: 'settings', settings }, ofBase)] : [])];
      }
      case 'archived': { const { claudeSessionId, ...rest } = base; return plain({ kind, ...rest }); }
      case 'user_text': S.sent = e.uuid || null; return [{ event: e }];
      case 'notify': {
        const out = e.turn && !S.run ? [begin(S, ofBase, byOf(e))] : running(S, ofBase);
        const n = some({ source: e.source || 'task', title: e.title || e.summary || 'Background task', from: e.from, body: e.body, status: e.status, exit: e.exit });
        return [...out, ev({ type: 'item', kind: 'note', phase: 'end', id: e.uuid || randomUUID(), turn: S.run, at: Date.now(), ...n }, ofBase)];
      }
      case 'msg': {
        const m = e.msg || {}, t = Date.now();
        if (m.type === 'assistant') return [...running(S, ofBase), ...S.reader.assistant(m, S.run, t).map((x) => ev(x, ofBase))];
        if (m.type === 'user') return S.run ? S.reader.results(m, S.run, t).map((x) => ev(x, ofBase)) : [];
        if (m.type !== 'result') return [];
        const out = running(S, ofBase), turn = S.run;
        out.push(...S.reader.cut(turn).map((x) => ev(x, ofBase)));
        for (const rid of S.asks.keys()) out.push(ev({ type: 'ask.done', id: rid, how: 'gone' }, ofBase));
        S.asks.clear();
        S.run = null;
        return [...out, ev({ type: 'turn.end', turn, ...endOf(m), tokens: tokensOf(m.usage), at: t }, ofBase)];
      }
      case 'approval': {
        const q = e.tool === 'AskUserQuestion' && Array.isArray(e.input?.questions) ? e.input.questions : null;
        const ask = q ? { kind: 'question', questions: q.map((x, i) => ({ id: String(i), text: String(x.question || ''), ...some({ title: x.header }), ...(x.multiSelect ? { many: true } : {}), own: true,
          options: (x.options || []).map((o) => ({ id: String(o.label), label: String(o.label), ...some({ description: o.description }) })) })) }
          : { kind: 'permission', text: e.title || `Allow ${e.tool}?`, ...(e.description || e.reason ? { why: [e.description, e.reason].filter(Boolean).join('\n') } : {}),
            choices: [{ id: 'allow', label: 'Allow', tone: 'allow' }, ...(e.canAlways ? [{ id: 'always', label: 'Always allow', tone: 'always' }] : []), { id: 'deny', label: 'Deny', tone: 'deny' }] };
        S.asks.set(e.rid, ask);
        return [ev({ type: 'ask', id: e.rid, ...(S.run ? { turn: S.run } : {}), ...(e.toolUseId && S.reader.uses.has(e.toolUseId) ? { item: e.toolUseId } : {}), ...ask }, ofBase)];
      }
      case 'approval_done': return S.asks.delete(e.rid) ? [ev({ type: 'ask.done', id: e.rid, how: e.cancelled ? 'gone' : 'answered' }, ofBase)] : [];
      case 'denied': return notice(S, ofBase, { code: 'denied', level: 'warn', text: [`Not allowed: ${e.tool || 'a tool'}`, e.reason || e.message].filter(Boolean).join('\n') });
      case 'limit': return notice(S, ofBase, limitNotice({ status: e.status, resetsAt: e.resetsAt, utilization: e.utilization }));
      case 'sys': {
        const k = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
        switch (e.subtype) {
          case 'hook': return notice(S, ofBase, { code: 'hook', level: e.outcome === 'success' ? 'info' : 'warn', text: `Hook (${[e.event, e.name].filter(Boolean).join(' · ')})${e.text ? `: ${e.text}` : `: ${e.outcome}`}` });
          case 'info': return notice(S, ofBase, { code: 'info', level: e.level === 'error' ? 'error' : 'warn', text: String(e.text || '') });
          case 'compact': return notice(S, ofBase, { code: 'compacted', level: 'info', text: `Context compacted${e.trigger === 'auto' ? ' automatically' : ''}${e.pre ? ` · ${k(e.pre)} → ${k(e.post || 0)} tokens` : ''}` });
          case 'retry': return notice(S, ofBase, { code: 'retry', level: 'warn', text: `The API is being retried${e.attempt ? ` (${e.attempt}${e.max ? ` of ${e.max}` : ''})` : ''}${e.status ? ` · ${e.status}` : ''}` });
          case 'local': return notice(S, ofBase, { code: 'info', level: 'info', text: String(e.text || '') });
          default: return plain({ kind, ...base });
        }
      }
      case 'closed': S.run = null; S.asks.clear(); return plain({ kind, ...base });
      default: { const { claudeSessionId, ...rest } = base; return plain({ kind, ...rest }); }
    }
  }
  return { from, asks: (sid) => at(sid).asks, forget: (sid) => of.delete(sid) };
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
  const claude = claudeRelay(), engineOf = new Map(); // sid -> its engine, as its events say
  return {
    // (`e`: an event of the older daemon's, `kind` and all, without its type and seq. One without an engine is Claude's.
    // `protocol`: that daemon's (shared.mjs): Codex's sessions follow the contract from 2 on, every engine's from 3.)
    from(e, protocol = 1) {
      if (e.engine) engineOf.set(e.sid, e.engine);
      const engine = e.engine || engineOf.get(e.sid) || 'claude';
      return engine === 'codex' && protocol < 2 ? from(e) : engine === 'claude' && protocol < 3 ? claude.from(e) : [{ event: e }];
    },
    toOld(cmd, protocol = 1) {
      const engine = engineOf.get(cmd.sid) || cmd.engine || 'claude';
      return engine === 'codex' ? (protocol < 2 ? toOld(cmd, at(cmd.sid).asks) : cmd) : engine === 'claude' && protocol < 3 ? toOldClaude(cmd, claude.asks(cmd.sid)) : cmd;
    },
    forget: (sid) => { of.delete(sid); claude.forget(sid); engineOf.delete(sid); },
  };
}
