// The servers the page offers (its picker): this machine, then the ones connected to most recently, then the rest of
// ~/.ssh/config in its own order. Owns the list of the servers picked (client.json); given the folder it is kept in,
// next to the local daemon's state.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeAtomic } from './skills.mjs';

// Host entries of ~/.ssh/config (and the files it Includes), without patterns (*, ?, !).
function sshHosts() {
  const out = [], seen = new Set();
  const sshDir = path.join(os.homedir(), '.ssh');
  const expand = (p) => {
    p = p.replace(/^~(?=$|\/)/, os.homedir());
    p = path.resolve(sshDir, p);
    if (!/[*?]/.test(path.basename(p))) return [p];
    const re = new RegExp('^' + path.basename(p).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
    try { return fs.readdirSync(path.dirname(p)).filter((f) => re.test(f)).sort().map((f) => path.join(path.dirname(p), f)); } catch { return []; }
  };
  const read = (file, depth) => {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
    let block = []; // the entries the current Host line named
    for (const raw of text.split(/\r?\n/)) { // (a config saved with CRLF endings too)
      const m = /^\s*(\w+)\s*(?:=\s*|\s+)(.*)$/.exec(raw.replace(/(^|\s)#.*/, ''));
      if (!m) continue;
      const key = m[1].toLowerCase();
      const args = (m[2].match(/"[^"]*"|\S+/g) || []).map((a) => a.replace(/^"|"$/g, ''));
      if (key === 'include' && depth < 8) for (const a of args) for (const f of expand(a)) read(f, depth + 1);
      else if (key === 'host') {
        block = [];
        for (const a of args) {
          if (/[*?!]/.test(a) || seen.has(a)) continue;
          seen.add(a);
          const e = { host: a };
          out.push(e);
          block.push(e);
        }
      } else if (key === 'match') block = [];
      else if (key === 'hostname' || key === 'user') for (const e of block) e[key] ??= args[0];
    }
  };
  read(path.join(sshDir, 'config'), 0);
  return out;
}

export function createTargets({ dir: LOCAL_DIR }) {
  // Servers picked in the page, newest first: ['local' | 'ssh:<host>'] (kept next to the local daemon's state).
  const CLIENT_FILE = path.join(LOCAL_DIR, 'client.json');
  const readClientState = () => { try { return JSON.parse(fs.readFileSync(CLIENT_FILE, 'utf8')); } catch { return {}; } };
  function rememberTarget(id) {
    const st = readClientState();
    st.recent = [{ id, at: Date.now() }, ...(st.recent || []).filter((x) => x.id !== id)].slice(0, 30);
    try { fs.mkdirSync(LOCAL_DIR, { recursive: true }); writeAtomic(CLIENT_FILE, JSON.stringify(st, null, 2) + '\n'); } catch {}
  }
  // ✕ in the picker: the server leaves the recent list. One from ~/.ssh/config stays in the picker, back in its
  // place there; one typed in by hand is gone.
  function forgetTarget(id) {
    const st = readClientState();
    if (!(st.recent || []).some((x) => x.id === id)) return;
    st.recent = st.recent.filter((x) => x.id !== id);
    writeAtomic(CLIENT_FILE, JSON.stringify(st, null, 2) + '\n');
  }
  // Whether `id` is on the recent list: a server the user picked before.
  const picked = (id) => (readClientState().recent || []).some((x) => x.id === id);
  // `current`: the server of the tab asking (marked in its picker).
  function targets(current) {
    const recent = readClientState().recent || [];
    const when = new Map(recent.map((x) => [x.id, x.at]));
    const config = sshHosts();
    const inConfig = new Set(config.map((e) => e.host));
    const ssh = [
      ...recent.filter((x) => x.id.startsWith('ssh:') && !inConfig.has(x.id.slice(4))).map((x) => ({ host: x.id.slice(4) })), // typed in by hand
      ...config,
    ].map((e) => ({ id: `ssh:${e.host}`, host: e.host, detail: e.hostname || e.user ? `${e.user ? e.user + '@' : ''}${e.hostname || e.host}` : '', lastUsed: when.get(`ssh:${e.host}`) || null }));
    const used = ssh.filter((t) => t.lastUsed).sort((a, b) => b.lastUsed - a.lastUsed);
    return {
      current: current || null,
      list: [{ id: 'local', local: true, host: os.hostname(), detail: 'this machine', lastUsed: when.get('local') || null }, ...used, ...ssh.filter((t) => !t.lastUsed)],
    };
  }
  return { targets, rememberTarget, forgetTarget, picked };
}
