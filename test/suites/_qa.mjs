// What the suites split from the old quick suite's part A share (basics, render, input, files, sidebar).
import { workDir, addFolder, check, expectSoon } from '../lib.mjs';

// A project folder: a Python file, src/notes.md, and a .claude/settings.local.json that starts Claude here in plan
// mode (which IroWell does not offer: a draft here asks before edits). `name` must be the suite's own (the suites of a run share its output folder).
export const work = (name) => workDir(name, {
  'calc.py': 'def add(a, b):\n    return a + b\n',
  'src/notes.md': '# notes\n',
  '.claude/settings.local.json': JSON.stringify({ permissions: { defaultMode: 'plan' } }),
});

// A blank session (a Claude process sent nothing yet) in folder `dir`, open on the page: its sid (`engine`: of that
// engine, else the default one). The folder is added first, as a user would: else, right after the page connects, its
// folder list (fetched as it came up) can arrive after the one the new session pushed, and hide the unlisted folder's row.
export async function openBlank(page, cmd, dir, engine) {
  await addFolder(page, dir);
  const r = await cmd({ type: 'new', engine, cwd: dir, blank: true }), sid = r.data?.sid;
  if (!sid) check(false, `a blank session starts (${JSON.stringify(r)})`);
  await page.locator(`.folder[data-dir="${dir}"] .sess`).first().click({ timeout: 10000 });
  await expectSoon(() => page.locator('#input').isEnabled(), 'a blank session opens and takes input', 15000);
  return sid;
}
