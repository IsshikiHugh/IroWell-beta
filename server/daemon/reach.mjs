// Client reachability, port forwarding, and the remote prompt.
import path from "node:path";
import { readJson, isPort, onLoopback, portList, listenError, portAnswers } from "../shared.mjs";
import os from "node:os";
import { randomUUID } from "node:crypto";

export function createReach(context) {
  const { writeJson } = context;

  // ---- where the user is: on this machine, or on another computer that reaches it over ssh ----
  // client.mjs says which on every connection (`reach`), and the last word is kept across restarts: a
  // session can start with no client connected (one taken over in an update). A session that starts while
  // the user is remote is told so: skills/remote/prompt.md is added to its system prompt, with {{ssh}} (the
  // name the user's ssh knows this host by) and {{host}} (the host's own name) filled in. A session on the
  // user's own machine gets none of it.
  const REACH_FILE = path.join(context.DIR, 'reach.json');
  let REACH = readJson(REACH_FILE, {}); // { remote, ssh } as last said
  const reach = new Map(); // connection -> { remote, ssh, ports: it forwards a port when asked }
  const REMOTE_PROMPT_FILE = context.SKILLS_DIR && path.join(context.SKILLS_DIR, 'remote', 'prompt.md');
  function remotePrompt() {
    if (!REACH.remote) return '';
    const vars = { ssh: REACH.ssh, host: os.hostname() };
    return context.readPrompt(REMOTE_PROMPT_FILE).replace(/\{\{(ssh|host)\}\}/g, (_, k) => vars[k]);
  }
  // A question to the clients `to`, all under one rid (`type`: the message; they answer it with portReply, peersReply):
  // the first answer, else the first error once each has failed, or `late` after `ms`. `drop`: a client that goes away
  // has failed (`elsewhere`).
  const clientWaits = new Map(); // rid -> { done(answer), fail(error) }
  function askClients(to, type, cmd, { ms, late, drop = false }) {
    const rid = randomUUID().slice(0, 8);
    return new Promise((resolve, reject) => {
      let left = to.length;
      const errors = [], end = () => { clearTimeout(timer); clientWaits.delete(rid); if (drop) for (const x of to) x.off('close', gone); };
      const w = { done: (v) => { end(); resolve(v); }, fail: (e) => { errors.push(e); if (--left > 0) return; end(); reject(errors[0]); } };
      const timer = setTimeout(() => { end(); reject(new Error(late)); }, ms);
      const gone = () => w.fail(Object.assign(new Error('The IroWell client went away before it answered'), { elsewhere: true }));
      clientWaits.set(rid, w);
      for (const x of to) { if (drop) x.once('close', gone); x.write(context.line({ type, rid, ...cmd })); }
    });
  }
  Object.assign(context.handlers, {
    reach(c, { remote: far, ssh, ports }) {
      const r = { remote: !!far, ssh: far && /^[\w.@%:[\]+-]{1,200}$/.test(ssh || '') ? ssh : '', ports: !!far && !!ports };
      reach.set(c, r);
      if (REACH.remote !== r.remote || REACH.ssh !== r.ssh) writeJson(REACH_FILE, REACH = { remote: r.remote, ssh: r.ssh });
    },
    // From a session here that serves something on `port` (skills/remote/port.mjs): the clients that reach
    // this host over ssh forward it, and the first that can says where it is on the user's computer
    // ({ local, why: why that is another number }). `local`: the local port to put it on, when it matters
    // which. `here`: the user is on this machine, and the port is at localhost as it is.
    portRequest(c, { port, local = null }) {
      port = Number(port);
      if (!isPort(port)) throw new Error('A port is a number from 1 to 65535');
      if (local != null && !isPort(local)) throw new Error('A local port is a number from 1 to 65535');
      const able = [...context.clients].filter((x) => reach.get(x)?.ports);
      if (!able.length) {
        // (with nobody connected: where the user was last)
        if (reach.size ? [...reach.values()].some((r) => !r.remote) : REACH.remote === false) return { here: true };
        throw new Error('No IroWell client that can forward a port is connected to this host right now');
      }
      return askClients(able, 'portRequest', { port, local }, { ms: 40000, late: 'The IroWell client did not answer' });
    },
    portReply(c, { rid, local, why, error }) {
      const w = clientWaits.get(rid);
      if (!w) return;
      if (error == null && Number.isInteger(local)) w.done({ local, why: typeof why === 'string' ? why : '' });
      else w.fail(new Error(String(error || 'The IroWell client could not forward the port')));
    },
    // Whether something on this host has each of `ports` (at localhost, where a forward connects): the Ports
    // dialog shows it beside the port. Asked by trying to listen there, which a port in use refuses: no
    // connection is made to the program that has it, every few seconds while the dialog is open (and one to a
    // port that a forward on this same machine listens on would go round through that forward). Only where
    // listening says nothing (a listener on every address doesn't stop one on 127.0.0.1 on macOS; a port
    // below 1024) is the port connected to.
    async portsBusy(c, { ports }) {
      const either = async (probe) => (await onLoopback(probe)).some(Boolean);
      return Object.fromEntries(await Promise.all(portList(ports).map(async (p) => [p, await either(async (host) => await listenError(p, host) === 'EADDRINUSE') || await either((host) => portAnswers(p, host))])));
    },
    // What the next session is told on top of its engine's own prompt (the tests read it).
    uiPrompt: () => context.uiPrompt(),
  });

  return {
    remotePrompt,
    askClients,
    get reach() { return reach; },
    get clientWaits() { return clientWaits; }
  };
}
