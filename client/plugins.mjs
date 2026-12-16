// The plugins as this client serves them to the page: the list (and where each shows, in what order: plugins.json),
// what each keeps (plugin-data/), a file of one to look at, and a web page's icon fetched for one. Owns the icons
// fetched so far; given the local daemon's state folder (where plugins.json and plugin-data/ are) and the servers the
// page offers (./targets.mjs, for the Plugins page's picker).
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { filesUnder, readJson } from '../server/shared.mjs';
import { writeAtomic } from './skills.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// The plugins (plugins/<name>/): what each adds to the page, its widget (client/ui/widgets.js). A plugin is a
// folder with plugin.json ({ title, description }) and ui.js, which the page imports; ui.css beside it, if
// there is one, styles it. The page reads them from here, so an edit shows with the next page load.
// Which servers each one shows on, and the order of the widgets, are the Plugins page's (Settings → Plugins),
// kept in plugins.json next to the local daemon's state: { where: { <name>: 'off' | [server ids] }, order:
// [names] }. One `where` doesn't name shows on every server; one `order` doesn't name comes after the
// others, by name.
export const PLUGINS_DIR = process.env.IRO_PLUGINS_DIR || path.join(HERE, '..', 'plugins');
const PLUGIN_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/; // (a class name too: plugin-<name>)
// 'all', 'off', or the ids of the servers it shows on
const whereOf = (all, name) => (all[name] === 'off' || Array.isArray(all[name]) ? all[name] : 'all');
export const showsOn = (where, target) => where === 'all' || (Array.isArray(where) && where.includes(target));

export function createPlugins({ dir: LOCAL_DIR, targets }) {
  const pluginsFile = () => path.join(LOCAL_DIR, 'plugins.json');
  function readPluginsConfig() {
    const j = readJson(pluginsFile(), {});
    return { where: j.where && typeof j.where === 'object' ? j.where : {}, order: Array.isArray(j.order) ? j.order.filter((n) => typeof n === 'string') : [] };
  }
  function writePluginsConfig(cfg) {
    fs.mkdirSync(LOCAL_DIR, { recursive: true });
    writeAtomic(pluginsFile(), JSON.stringify(cfg, null, 2) + '\n');
  }
  function listPlugins() {
    let dirs;
    try { dirs = fs.readdirSync(PLUGINS_DIR, { withFileTypes: true }); } catch { return []; }
    const { where, order } = readPluginsConfig();
    const rank = (name) => { const i = order.indexOf(name); return i < 0 ? Infinity : i; };
    return dirs.filter((e) => e.isDirectory() && PLUGIN_NAME.test(e.name) && fs.existsSync(path.join(PLUGINS_DIR, e.name, 'ui.js')))
      .map((e) => e.name).sort().sort((a, b) => rank(a) - rank(b)).map((name) => {
        const dir = path.join(PLUGINS_DIR, name);
        let files = [];
        try { files = filesUnder(dir); } catch {}
        const base = { name, where: whereOf(where, name), files };
        let meta;
        try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8')); } catch (e) { return { ...base, title: name, error: `plugin.json: ${e.message}` }; }
        return { ...base, title: String(meta?.title || name), description: String(meta?.description || ''), css: fs.existsSync(path.join(dir, 'ui.css')) };
      });
  }
  // The Plugins page: every plugin, and the servers it can be shown on (the picker's list).
  const pluginPage = (current) => ({ current, plugins: listPlugins(), servers: targets(current).list.map(({ id, host, detail }) => ({ id, host, detail })) });
  function setPluginWhere({ name, where }) {
    if (!listPlugins().some((p) => p.name === name)) throw new Error(`No plugin named ${name}`);
    const ok = where === 'all' || where === 'off' || (Array.isArray(where) && where.every((id) => typeof id === 'string' && /^(local|ssh:.+)$/.test(id)));
    if (!ok) throw new Error('Show it on every server, on some ([server ids]), or off');
    const cfg = readPluginsConfig();
    if (where === 'all') delete cfg.where[name]; else cfg.where[name] = Array.isArray(where) ? [...new Set(where)] : where;
    writePluginsConfig(cfg);
  }
  // `names`: the plugins in the order their widgets go.
  function setPluginOrder({ names }) {
    if (!Array.isArray(names) || !names.every((n) => typeof n === 'string' && PLUGIN_NAME.test(n))) throw new Error('The order is a list of plugin names');
    const cfg = readPluginsConfig();
    cfg.order = [...new Set(names)];
    writePluginsConfig(cfg);
  }
  // What a plugin keeps (its ui.js: load() and save(data), ui/widgets.js): one JSON value per plugin, in
  // plugin-data/<name>.json on this computer, next to the local daemon's state. Never on a server.
  const PLUGIN_DATA_MAX = 1 << 20;
  const pluginDataFile = (name) => {
    if (!PLUGIN_NAME.test(name || '')) throw new Error('No such plugin');
    return path.join(LOCAL_DIR, 'plugin-data', `${name}.json`);
  };
  // Its version: a hash of the file as it is ('' while there is none). Two pages that both loaded it would
  // otherwise each save their own copy over the other's: a save that names the version it was read at
  // (`base`) is refused once the file has changed since, with what it holds now, to merge into and save again.
  const pluginText = (name) => { try { return fs.readFileSync(pluginDataFile(name), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
  const textVersion = (text) => (text == null ? '' : createHash('sha1').update(text).digest('hex').slice(0, 16));
  // { data, version }.
  function pluginData({ name }) {
    const text = pluginText(name);
    return { data: text == null ? null : JSON.parse(text), version: textVersion(text) };
  }
  // The new version; a stale `base`: an error with `conflict` set.
  function savePluginData({ name, data, base }) {
    const file = pluginDataFile(name), text = JSON.stringify(data ?? null, null, 2) + '\n';
    if (text.length > PLUGIN_DATA_MAX) throw new Error(`What ${name} keeps is over 1 MB`);
    if (base != null) {
      const now = pluginText(name);
      if (textVersion(now) !== base) {
        const e = new Error(`What ${name} keeps was changed elsewhere (another tab) since this page read it`);
        e.conflict = { data: now == null ? null : JSON.parse(now), version: textVersion(now) };
        throw e;
      }
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeAtomic(file, text);
    return { version: textVersion(text) };
  }
  // A web page's own icon (a plugin's api.siteIcon(url): the bookmarks'), fetched here because the page can't
  // read another site: the <link rel="icon"> its HTML names, else /favicon.ico. A data: URL, or null when it
  // has none we can get. Kept while this client runs (a miss for 10 minutes); `fresh` asks the page again
  // (a bookmark just saved). IRO_SITE_ICONS_LOCAL=1 (the tests): only pages on this machine are asked.
  const siteIcons = new Map(); // url → { at, p: Promise<string|null> }
  const ICON_MAX = 512 << 10, ICON_MISS_MS = 10 * 60e3;
  async function siteIcon({ url, fresh }) {
    let u;
    try { u = new URL(String(url)); } catch { return null; }
    if (!/^https?:$/.test(u.protocol)) return null;
    if (process.env.IRO_SITE_ICONS_LOCAL && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname)) return null;
    const hit = siteIcons.get(u.href);
    if (hit && !fresh && (Date.now() - hit.at < ICON_MISS_MS || hit.found)) return hit.p;
    const entry = { at: Date.now(), found: false, p: null };
    entry.p = findIcon(u).catch(() => null).then((d) => { entry.found = d != null; return d; });
    siteIcons.set(u.href, entry);
    return entry.p;
  }
  async function getCapped(url, max) { // { res, bytes } of a GET, or null; at most `max` bytes are read
    const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(5000), headers: { 'user-agent': 'Mozilla/5.0 (IroWell)', accept: '*/*' } });
    if (!res.ok || !res.body) return null;
    const chunks = [];
    let n = 0;
    for await (const c of res.body) {
      chunks.push(c);
      n += c.length;
      if (n >= max) break; // (the start of an HTML page is enough; an icon this big is no icon)
    }
    return { res, bytes: Buffer.concat(chunks), whole: n < max };
  }
  // What an icon's bytes are, by their start (a server often says octet-stream, or text/html for a missing one).
  function iconType(b) {
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
    if (b[0] === 0 && b[1] === 0 && (b[2] === 1 || b[2] === 2) && b[3] === 0) return 'image/x-icon';
    if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
    if (b.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
    if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
    const head = b.subarray(0, 512).toString('utf8').trimStart();
    if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(head)) return 'image/svg+xml';
    return null;
  }
  async function findIcon(u) {
    const tries = [];
    const page = await getCapped(u.href, 256 << 10).catch(() => null);
    if (page && /html/i.test(page.res.headers.get('content-type') || '')) {
      const html = page.bytes.toString('utf8');
      const links = [];
      for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
        const attr = (k) => tag.match(new RegExp(`\\b${k}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'))?.slice(1).find((x) => x != null);
        const rel = (attr('rel') || '').toLowerCase().split(/\s+/);
        const href = attr('href');
        if (!href || rel.includes('mask-icon') || !(rel.includes('icon') || rel.includes('apple-touch-icon'))) continue;
        const size = Math.max(0, ...(attr('sizes') || '').split(/\s+/).map((s) => parseInt(s, 10) || 0));
        // a plain icon before a touch icon; of those, the smallest one of 32px or more, then the biggest smaller one
        const rank = (rel.includes('icon') ? 0 : 10000) + (size >= 32 ? size : size ? 5000 - size : 4000);
        try { links.push({ href: new URL(href.replace(/&amp;/g, '&'), page.res.url).href, rank }); } catch {}
      }
      tries.push(...links.sort((a, b) => a.rank - b.rank).map((l) => l.href));
    }
    tries.push(new URL('/favicon.ico', (page?.res.url) || u.href).href);
    for (const href of [...new Set(tries)]) {
      if (href.startsWith('data:image/')) return href;
      if (!/^https?:/.test(href)) continue;
      const r = await getCapped(href, ICON_MAX).catch(() => null);
      const type = r?.whole && r.bytes.length ? iconType(r.bytes) : null;
      if (type) return `data:${type};base64,${r.bytes.toString('base64')}`;
    }
    return null;
  }
  // A file of a plugin's folder, to look at on the Plugins page.
  function pluginFile({ name, file }) {
    const p = listPlugins().find((x) => x.name === name);
    if (!p || !p.files.includes(file)) throw new Error('No such file');
    const full = path.join(PLUGINS_DIR, name, file);
    if (fs.statSync(full).size > 1 << 20) throw new Error(`${file} is over 1 MB: open it in an editor`);
    return fs.readFileSync(full, 'utf8');
  }
  return { listPlugins, pluginPage, setPluginWhere, setPluginOrder, pluginData, savePluginData, siteIcon, pluginFile };
}
