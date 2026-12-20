// Opt-in protocol check of the Codex adapter (server/engines/codex) against the pinned binary: its schema has the methods
// the adapter calls, and its account, models, permissions, MCP servers and skills read as the contract has them, with a
// conversation started and stopped. Isolated home; no login or model turns.
// node test/codex-native.mjs /absolute/path/to/@openai/codex/bin/codex.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const bin = process.argv[2];
if (!bin) throw Error('Pass the absolute path to the pinned codex.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iro-codex-native-'));
process.env.CODEX_HOME = path.join(root, 'home');
fs.mkdirSync(process.env.CODEX_HOME);
process.env.IRO_TEST_CODEX_BIN = path.resolve(bin);
const { default: codex } = await import('../server/engines/codex/index.mjs');
const { openEngine } = await import('../server/engines/registry.mjs');
const wrong = [];
const engine = openEngine(codex, { home: path.join(root, 'engine'), event: () => {}, narrow: () => {}, log: () => {}, skills: () => [] }, (text) => wrong.push(text));
try {
  const schema = path.join(root, 'schema');
  execFileSync(process.execPath, [bin, 'app-server', 'generate-json-schema', '--experimental', '--out', schema]);
  // This exact executable is the fixture's schema authority: a method the adapter calls that is gone fails here.
  const protocol = fs.readFileSync(path.join(schema, 'ClientRequest.json'), 'utf8');
  const called = [...new Set([...fs.readFileSync(new URL('../server/engines/codex/index.mjs', import.meta.url), 'utf8').matchAll(/rpc\.call\('([\w/]+)'/g)].map((m) => m[1]))];
  const gone = called.filter((m) => !protocol.includes(`"${m}"`));
  assert(!gone.length, `methods the adapter calls that this Codex lacks: ${gone.join(', ')}`);

  assert((await engine.runtime()).ok);
  const { models } = await engine.models({ cwd: root });
  assert(models.length && models.every((m) => m.id && m.label));
  const access = await engine.access({ cwd: root });
  assert(access.groups[0].options.some((o) => o.id === ':read-only'));
  assert.equal((await engine.account()).signedIn, false);
  assert(Array.isArray((await engine.mcp({ cwd: root })).servers));
  const skillDir = path.join(process.env.CODEX_HOME, 'skills', 'iro-fixture');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: iro-fixture\ndescription: A temporary protocol test skill.\n---\nReport the current directory.\n');
  const skill = (await engine.commands({ cwd: root })).commands.find((c) => c.name === 'iro-fixture');
  assert.equal(skill?.path, fs.realpathSync(path.join(skillDir, 'SKILL.md')), 'skills/list finds a newly created enabled skill');

  const run = await engine.start({ sid: 's1', cwd: root, instructions: 'Test instructions.', skills: [], tools: { name: 'irowell', command: process.execPath, args: [path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'server', 'tools.mjs')], env: {} }, settings: { access: { profile: 'auto-review' } } });
  await run.stop();
  assert(!wrong.length, `breaks the contract: ${wrong.join('; ')}`);
  console.log('PASS pinned schema, runtime, models, permissions, account, MCP, skills, start and stop (no model calls)');
} finally {
  await engine.dispose?.();
  fs.rmSync(root, { recursive: true, force: true });
  process.exit(process.exitCode || 0);
}
