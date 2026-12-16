// "workplace <args>": the session runs the irowell:workplace skill's script with them. (The script knows a session by its
// engine's variable, which a fake has not: it is named the way Claude's tools have it.)
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills', 'workplace', 'workplace.mjs');
export default [
  // `Look in <dir> n times`: commands that ran there (nothing really runs)
  { match: /^Look in (\S+) (\d) times?$/, steps: (m) => [...Array.from({ length: Number(m[2]) }, () => ({ tool: 'command', command: 'ls', cwd: m[1], output: '', exit: 0 })), { text: 'looked' }] },
  { match: /^workplace (.+)$/, steps: (m, ctx) => [{ tool: 'command', run: true, command: `CLAUDE_CODE_SESSION_ID=${ctx.c.id} ${JSON.stringify(process.execPath)} ${JSON.stringify(SCRIPT)} ${m[1]}`, describe: 'Workplace' }, { text: 'done' }] },
];
