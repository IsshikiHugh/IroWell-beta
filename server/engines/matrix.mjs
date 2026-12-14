// docs/engines.md: which engine supports what, and what the page does without it. Made from the declarations:
//   node server/engines/matrix.mjs     writes it (the `engines` suite fails while it is out of date)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AREAS, FEATURES, WITHOUT } from './contract.mjs';
import claude from './claude/support.mjs';
import codex from './codex/support.mjs';

export const ENGINES = [claude, codex];
export const FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs', 'engines.md');

const MARK = { no: '—', todo: '○' };
const row = (cells) => `| ${cells.map((c) => String(c).replaceAll('|', '\\|')).join(' | ')} |`;
const table = (head, rows) => [row(head), row(head.map(() => '---')), ...rows.map(row)].join('\n');

export function matrix(engines = ENGINES) {
  const features = Object.entries(FEATURES);
  const optional = features.filter(([, f]) => !f.required);
  const without = ({ how, text }) => (text ? `${how}: ${text}` : how);
  const missing = (can) => engines.map((e) => {
    const rows = optional.filter(([id]) => e.supports[id].can === can).map(([id, f]) => [`\`${id}\``, f.shows, e.supports[id].why, without(f.without)]);
    return rows.length ? `### ${e.label}\n\n${table(['Feature', 'On the page', can === 'no' ? 'Why' : 'What is missing', 'Without it'], rows)}` : `### ${e.label}\n\nNone.`;
  }).join('\n\n');
  const count = (e, can) => optional.filter(([id]) => (can ? e.supports[id].can === can : e.supports[id] === true)).length;
  return `# What each engine supports

<!-- Made by \`node server/engines/matrix.mjs\` from server/engines/*/support.mjs. Don't edit it by hand. -->

An engine is what runs a conversation: Claude Code, Codex. Everything that can differ between engines is a feature in \`server/engines/contract.mjs\`; each engine says in its \`support.mjs\` whether it has it. A feature that is missing looks the same for every engine.

The page doesn't follow this list yet: until an engine has moved over to the contract, its pages can still differ in ways this list doesn't show.

${table(['', 'Supported', 'Not finished', 'Not possible'], engines.map((e) => [e.label, `${count(e)} of ${optional.length}`, count(e, 'todo'), count(e, 'no')]))}

**What the page does without a feature**

${Object.entries(WITHOUT).map(([how, text]) => `- **${how}**: ${text}`).join('\n')}

## Not possible

The engine can't do it.

${missing('no')}

## Not finished

The engine can do it (or probably can, where it says "not tried"); IroWell's side is missing, or not complete. Until then it counts as missing.

${missing('todo')}

## Every feature

✓ supported, ○ not finished, — not possible

${Object.entries(AREAS).map(([area, title]) => `### ${title}\n\n${table(['Feature', 'On the page', ...engines.map((e) => e.label), 'Without it'],
    features.filter(([, f]) => f.area === area).map(([id, f]) => [`\`${id}\``, f.shows, ...engines.map((e) => (e.supports[id] === true ? '✓' : MARK[e.supports[id].can])), f.required ? 'not an engine' : without(f.without)]))}`).join('\n\n')}
`;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  fs.writeFileSync(FILE, matrix());
  console.log(`wrote ${path.relative(process.cwd(), FILE)}`);
}
