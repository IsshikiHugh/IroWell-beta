// "workplace <args>": the session runs the irowell:workplace skill's script with them (the daemon knows the session by
// what the fake engine puts in the environment of the commands it runs: FAKE_SESSION).
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills', 'workplace', 'workplace.mjs');
export default [
  // `Look in <dir> n times`: commands that ran there (nothing really runs)
  { match: /^Look in (\S+) (\d) times?$/, steps: (m) => [...Array.from({ length: Number(m[2]) }, () => ({ tool: 'command', command: 'ls', cwd: m[1], output: '', exit: 0 })), { text: 'looked' }] },
  { match: /^workplace (.+)$/, steps: (m) => [{ tool: 'command', run: true, command: `${JSON.stringify(process.execPath)} ${JSON.stringify(SCRIPT)} ${m[1]}`, describe: 'Workplace' }, { text: 'done' }] },
];
