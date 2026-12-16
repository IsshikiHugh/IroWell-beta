// What the user sets once for every server, kept on this computer and given to each daemon: Slack's settings, and their
// style (the part of the system prompt that is theirs). Owns the copies kept here (away-shared.json, my-style.json) and
// whether each daemon has the style; given the local daemon's state folder and the connections (./connections.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readJson } from '../server/shared.mjs';
import { writeAtomic } from './skills.mjs';

export function createSettings({ dir: LOCAL_DIR, conns }) {
  const { request } = conns;
  // ---- Slack's settings, the same on every server ----
  // The user's Slack app (its tokens: only this user reads the file) is kept here, and given to each daemon when it says
  // hello. A change made on one server's page (Settings) is kept as the page gave it, once that daemon took it (it tried
  // the tokens), and given to every other one connected. What a daemon says it has is never kept or passed on, at hello or
  // with a change (not even right after the page's change), or anything running as the user on one server (writing its
  // state files, or answering on its socket) could give every server its own Slack app and user, and so answer their
  // requests on Slack; and a client that never had them (on another computer) would take them off every server with its
  // first change. (A daemon from before this answers neither command: it keeps its own.)
  const SLACK_KEYS = ['appToken', 'botToken', 'userId'];
  const slackFile = () => path.join(LOCAL_DIR, 'away-shared.json'); // { slack: the tokens, null: taken off, at: { slack: when, ms } } (named after away mode, which had it first)
  const readSlack = () => readJson(slackFile(), null);
  function keepSlack(slack, at) {
    fs.mkdirSync(LOCAL_DIR, { recursive: true });
    fs.writeFileSync(slackFile(), JSON.stringify({ slack, at: { slack: at } }), { mode: 0o600 });
    fs.chmodSync(slackFile(), 0o600);
  }
  // Page command `cmd` just changed them on daemon `c`: kept, and given to the others, and to `c` again with this
  // client's stamp (so that every server's stamp is by one clock: this one's).
  async function slackFrom(c, cmd) {
    let slack = null;
    if (cmd.type === 'slackSet') {
      // (tokens left out of it, unchanged, come from those kept here. With none of them, or older ones than that server had,
      // the change stays there: the daemon's answer is only compared, never taken.)
      slack = { ...readSlack()?.slack };
      for (const k of SLACK_KEYS) if (cmd[k] != null) slack[k] = String(cmd[k]).trim();
      const r = await request(c, { type: 'slackConfig' });
      if (!SLACK_KEYS.every((k) => slack[k] && r.data?.slack?.[k] === slack[k])) return;
    }
    const at = Date.now();
    keepSlack(slack, at);
    for (const o of conns.all()) if (o.up && o.lastHello) request(o, { type: 'slackConfigSet', slack, at });
  }
  // A daemon said hello: it gets what is kept here (set from a page through this client), when that is newer than its
  // own: another computer's client may have changed it on a server since, and the older copy would undo that.
  async function slackTo(c) {
    const kept = readSlack(), at = kept?.at?.slack;
    if (!Number.isFinite(at)) return;
    const r = await request(c, { type: 'slackConfig' });
    if (r.error == null && !((r.data?.at || 0) >= at)) await request(c, { type: 'slackConfigSet', slack: kept.slack ?? null, at });
  }
  // ---- the user's style: the part of the system prompt that is theirs, the same on every server ----
  // Kept here (Settings → System prompt → Your style) and given to each daemon when it says hello and whenever it is
  // saved, if newer than the one it has (see the daemon's STYLE_FILE). `styles`: whether each daemon has this copy ('ok').
  const styleFile = () => path.join(LOCAL_DIR, 'my-style.json'); // { text, at } (the daemon's own copy, on this machine too: style.json)
  const readStyle = () => { const j = readJson(styleFile(), {}); return { text: String(j.text ?? ''), at: Number(j.at) || 0 }; };
  const styleVersion = (text) => createHash('sha1').update(text).digest('hex').slice(0, 12);
  const styles = new WeakMap(); // connection -> 'ok' | 'newer' | 'failed'
  async function styleTo(c) {
    const kept = readStyle();
    if (!kept.at) return;
    const r = await request(c, { type: 'styleSet', text: kept.text, at: kept.at });
    styles.set(c, r.error == null ? (r.data?.at >= kept.at ? 'ok' : 'newer') : 'failed');
  }
  // Saved from the page (`version`: the text as the page read it; a copy changed since, by another page, is not written over).
  async function saveStyle({ text, version }) {
    if (typeof text !== 'string') throw new Error('A style is text');
    if (version !== styleVersion(readStyle().text)) throw new Error('Your style was changed since this page loaded it. Reload it (your edit stays as a draft) and save again.');
    const kept = { text: text.replace(/\s*$/, text.trim() ? '\n' : ''), at: Date.now() };
    writeAtomic(styleFile(), JSON.stringify(kept));
    await Promise.all(conns.all().filter((c) => c.up && c.lastHello).map((c) => styleTo(c).catch(() => {})));
  }
  // One at a time (a change and a hello each read the copy kept here, and send from it): in the order they came.
  let slackChain = Promise.resolve();
  const slackInTurn = (fn) => { const p = slackChain.then(fn); slackChain = p.catch(() => {}); return p; };
  // The style as kept here, with its version (the UI Skills page's), and whether daemon `c` has it ('ok', 'newer',
  // 'failed'; undefined: not asked yet).
  const style = () => { const st = readStyle(); return { text: st.text, version: styleVersion(st.text) }; };
  const styleOf = (c) => styles.get(c);
  return {
    slackTo: (c) => slackInTurn(() => slackTo(c)), slackFrom: (c, cmd) => slackInTurn(() => slackFrom(c, cmd)),
    styleTo, saveStyle, style, styleOf,
  };
}
