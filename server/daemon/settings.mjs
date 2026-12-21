// ---- settings ----
// This owns settings.json and style.json; the others read them through what createSettings returns. Given: the core
// (which engines there are), partial (the pages), and sampleAll (the usage sampler: a shorter interval may be due).
import path from 'node:path';
import { some } from '../engines/util.mjs';
import { profileId } from '../engines/codex/translate.mjs';
import { readJson } from '../shared.mjs';
import { writeJson } from './util.mjs';

export function createSettings({ DIR, core, partial, sampleAll }) {
  const SETTINGS_FILE = path.join(DIR, 'settings.json');
  // `suggest`: whether the engines guess the next message. `engineDefaults`: what a new session of each engine starts with
  // (by engine: { model, effort, access }; a missing one follows the engine's own). `usageInterval`: minutes between plan-usage samples (a divisor of 60, so samples sit on the clock).
  // `color`: the page's theme colour while it is on this machine (none: the built-in one). `disabledEngines`: the engines
  // switched off in Settings (ids): the page shows them only there (no new sessions, no model tab, no usage).
  const USAGE_INTERVALS = [5, 10, 15, 20, 30, 60];
  const settings = { suggest: true, usageInterval: 30, ...readJson(SETTINGS_FILE, {}) };
  if (!USAGE_INTERVALS.includes(settings.usageInterval)) settings.usageInterval = 30;
  { // The defaults of before the contract, Claude's `defaults` and Codex's `codexDefaults`, saved once as engineDefaults.
    // (This goes once every host's settings.json has been saved so.)
    const { defaults: claude, codexDefaults: codex } = settings;
    const add = (engine, now) => { if (!settings.engineDefaults?.[engine] && Object.keys(now).length) settings.engineDefaults = { ...settings.engineDefaults, [engine]: now }; };
    if (codex && typeof codex === 'object') add('codex', some({ model: codex.model, effort: codex.effort, access: codex.permissions ? { profile: profileId(codex.permissions, codex.approvalsReviewer) } : undefined }));
    if (claude && typeof claude === 'object') add('claude', some({ model: claude.model, effort: claude.effort, access: claude.mode && claude.mode !== 'plan' ? { mode: claude.mode } : undefined }));
    if (claude !== undefined || codex !== undefined) { delete settings.defaults; delete settings.codexDefaults; writeJson(SETTINGS_FILE, settings); }
  }
  const shownSettings = () => ({ suggest: settings.suggest, usageInterval: settings.usageInterval, engineDefaults: settings.engineDefaults || {},
    defaultEngine: settings.defaultEngine || null, intervals: USAGE_INTERVALS, color: settings.color || null, disabledEngines: settings.disabledEngines || [] });
  // The user's style (Settings → System prompt → Your style): kept by the client on the user's computer and given to
  // every daemon it connects to (styleSet), the same on every server; it follows IroWell's own part.
  const STYLE_FILE = path.join(DIR, 'style.json'); // { text, at }
  const style = () => { const j = readJson(STYLE_FILE, {}); return { text: typeof j.text === 'string' ? j.text : '', at: Number(j.at) || 0 }; };

  const handlers = {
    getSettings() { return shownSettings(); },
    // The user's style as the client keeps it (see STYLE_FILE): `at` says which is newer, so a client that has an older one
    // (or none) never writes over what another computer's client gave.
    styleSet(c, { text, at }) {
      if (typeof text !== 'string' || text.length > 100000 || !Number.isFinite(at)) throw new Error('A style is text, with when it was written');
      if (at > style().at) writeJson(STYLE_FILE, { text, at });
      return { at: style().at };
    },
    // The defaults for new sessions of `engine` ({ model, effort, access }; null/'' clears one; `engine` named with them), the usage sampling interval,
    // the page's theme colour on this machine (a colour name or #rrggbb; null/'' for the built-in one), and whether
    // `engine` is switched on (`enabled`; one stays on at least).
    async setSettings(c, { engine, cwd, defaults, defaultEngine, usageInterval, color, enabled }) {
      if ((defaults || enabled !== undefined) && !core.has(engine)) throw new Error('Unknown engine');
      if (enabled !== undefined) {
        const off = new Set((settings.disabledEngines || []).filter((id) => core.has(id)));
        if (enabled) off.delete(engine); else off.add(engine);
        if (core.ids().every((id) => off.has(id))) throw new Error('One engine at least stays enabled');
        if (off.size) settings.disabledEngines = [...off]; else delete settings.disabledEngines;
      }
      if (defaults) {
        // ({ model, effort, access }: checked by the engine when a session starts with them)
        const next = { ...settings.engineDefaults?.[engine], ...defaults };
        for (const k of Object.keys(next)) if (!['model', 'effort', 'access'].includes(k) || !next[k]) delete next[k];
        settings.engineDefaults = { ...settings.engineDefaults, [engine]: next };
      }
      if (defaultEngine !== undefined) {
        if (defaultEngine && !core.has(defaultEngine)) throw new Error('Unknown default engine');
        settings.defaultEngine = defaultEngine || null;
      }
      if (usageInterval != null) {
        if (!USAGE_INTERVALS.includes(Number(usageInterval))) throw new Error(`The interval must be one of ${USAGE_INTERVALS.join(', ')} minutes`);
        settings.usageInterval = Number(usageInterval);
      }
      if (color !== undefined) {
        if (color == null || color === '') delete settings.color;
        else if (typeof color === 'string' && /^([a-z]{2,16}|#[0-9a-f]{6})$/i.test(color)) settings.color = color.toLowerCase();
        else throw new Error('Bad theme colour');
      }
      writeJson(SETTINGS_FILE, settings);
      const out = shownSettings();
      partial('', { op: 'settings', settings: out });
      if (usageInterval != null) sampleAll(); // a shorter interval may already be due
      return out;
    },
    setSuggest(c, { on }) {
      settings.suggest = !!on;
      writeJson(SETTINGS_FILE, settings);
      return { suggest: settings.suggest };
    },
  };

  return {
    handlers, style,
    // (read only)
    suggest: () => settings.suggest, usageInterval: () => settings.usageInterval, defaultEngine: () => settings.defaultEngine,
    defaultsOf: (engine) => settings.engineDefaults?.[engine] || null,
  };
}
