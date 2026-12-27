// Quoting the conversation and naming attachments in the text: the conversation's right-click menu, > on a
// selection, the row above the input (q1, p1), their chips in the box (<q1>, <p1>: typed, or dragged in), and what
// goes to the engine (a quote and an image where the text names them, the others first); how many images a message takes. On the fake engine; how
// Claude gets the picture in its place: test/suites/claude-feed.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { PORT, startSuite, check, seen, expectSoon, endSuite, startSession, outDir, onFakes } from '../lib.mjs';
import { work } from './_qa.mjs';

onFakes();
const WORK = work('quote-work');
const S = await startSuite(PORT, { clipboard: true });
const { page } = S;
const REPLY = 'The page keeps the clock skew. Every replayed event carries the server time';
await startSession(page, WORK, `Reply with just: ${REPLY}`);
// (typed out first: the reply's own block shows once that is done)
await expectSoon(() => seen(page.locator('.md.assistant:not(.live) p', { hasText: 'Every replayed event' }), 1000), 'the reply comes', 15000);
const value = () => page.$eval('#input', (e) => e.value);
const menu = () => page.locator('.ctx-menu .ctx-item').allTextContents();

// Select `what` in the reply; returns the middle of the selection (for a right-click on it).
const select = (what) => page.evaluate((what) => {
  const blocks = [...document.querySelectorAll('.md.assistant:not(.live)')];
  let node = null;
  for (const b of blocks) {
    const w = document.createTreeWalker(b, NodeFilter.SHOW_TEXT);
    while (!node && w.nextNode()) if (w.currentNode.data.includes(what)) node = w.currentNode;
  }
  if (!node) throw new Error(`no ${JSON.stringify(what)} in the replies: ${JSON.stringify(blocks.map((b) => b.innerHTML))}`);
  document.activeElement?.blur(); // (as a press in the conversation does)
  node.parentElement.scrollIntoView({ block: 'center' });
  const r = document.createRange();
  const at = node.data.indexOf(what);
  r.setStart(node, at); r.setEnd(node, at + what.length);
  getSelection().removeAllRanges(); getSelection().addRange(r);
  const b = r.getBoundingClientRect();
  return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
}, what);

// right-click on a selection: Quote puts it in the row above the input, as q1
{
  const at = await select('Every replayed event carries the server time');
  await page.mouse.click(at.x, at.y, { button: 'right' });
  const items = await menu();
  await page.screenshot({ path: path.join(outDir(), 'quote-menu.png') });
  check(items.length === 3 && /^Quote/.test(items[0]) && /^Ask aside/.test(items[1]) && /^Copy/.test(items[2]), `the menu on a selection: Quote, Ask aside, Copy (${items})`);
  await page.locator('.ctx-menu .ctx-item', { hasText: 'Quote' }).click();
  await expectSoon(async () => await page.locator('#attach .thumb.quote').count() === 1 && /q1\s*Every replayed/.test(await page.locator('#attach .thumb.quote').textContent()), 'Quote: the quote is in the row above the input, as q1', 3000);
}

// <q1> typed in the box becomes its chip; a picture pasted is p1, and <p1> its chip too
{
  await page.click('#input');
  await page.keyboard.type('<q1>');
  await expectSoon(async () => await page.locator('#input .ref-q').count() === 1 && await value() === '<q1>', '<q1> typed becomes a chip (the value keeps <q1>)', 3000);
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('What does this mean, next to ');
  const took = await page.evaluate(async () => {
    const c = document.createElement('canvas'); c.width = c.height = 4;
    const png = await new Promise((r) => c.toBlob(r, 'image/png'));
    const dt = new DataTransfer();
    dt.items.add(new File([png], 'image.png', { type: 'image/png' }));
    const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    document.getElementById('input').dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  await expectSoon(async () => took && await page.locator('#attach .thumb:not(.quote)').count() === 1 && (await page.locator('#attach .thumb:not(.quote) .ref-label').textContent()) === 'p1', 'a pasted picture is p1 in the row', 3000);
  await page.keyboard.type('<p1>?');
  await expectSoon(async () => await page.locator('#input .ref-p img').count() === 1 && await value() === '<q1>\nWhat does this mean, next to <p1>?', `<p1> becomes a chip with the picture (${JSON.stringify(await value())})`, 3000);
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  check(await value() === '<q1>\nWhat does this mean, next to ' && await page.locator('#input .ref-p').count() === 0, `Backspace takes the chip away whole (${JSON.stringify(await value())})`);
  // the arrows step over a chip, stop before one that starts a line, and what is typed there goes before it
  {
    const was = await value(), at = () => page.$eval('#input', (e) => e.selectionStart);
    await page.$eval('#input', (e) => { e.value = '<q1>\n<p1>'; e.setSelectionRange(0); });
    const went = [];
    for (const key of ['ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowLeft', 'ArrowLeft', 'ArrowLeft']) { await page.keyboard.press(key); went.push(await at()); }
    check(went.join() === '4,5,9,5,4,0', `→ and ← step over a chip, with a stop before one at a line's start (${went})`);
    await page.$eval('#input', (e) => e.setSelectionRange(5));
    await page.keyboard.type('ab');
    check(await value() === '<q1>\nab<p1>', `typed before a chip at a line's start, it stays there (${JSON.stringify(await value())})`);
    await page.$eval('#input', (e, v) => { e.value = v; }, was);
  }
  await page.keyboard.type('<p1>?');
  await page.screenshot({ path: path.join(outDir(), 'quote-composer.png') });
  await page.keyboard.press('Enter');
  await expectSoon(async () => await page.locator('.turn-q-text .ref-q', { hasText: 'Every replayed event' }).count() === 1
    && (await page.locator('.turn-q-text .ref-q .ref-label').textContent()) === 'q1', 'the request shows q1 where the quote was named (not its text)', 10000);
  check(await page.locator('.turn-q-text .ref-p img').count() === 1 && (await page.locator('.turn-q-text .ref-p .ref-label').textContent()) === 'p1'
    && await page.locator('#attach .thumb').count() === 0 && await value() === '', 'the picture sits in the request where it was named, as p1; the row and the box are empty again');
  await page.screenshot({ path: path.join(outDir(), 'quote-sent.png') });
}

// (the conversations the fake engine keeps: each message as it got it)
const dir = path.join(process.env.IRO_DIR, 'engines', 'fake-a');
const got = () => fs.readdirSync(dir).filter((f) => f.endsWith('.json')).flatMap((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).turns)
  .flatMap((t) => t.events).filter((e) => e.type === 'item' && e.kind === 'user' && e.images?.length);
// what the engine got: the quote where it was named, the picture's mark (OBJ) where it was named in the text
{
  const m = await expectSoon(() => got().at(-1), 'the message with the picture reaches the engine', 10000);
  check(m?.text === '> Every replayed event carries the server time\nWhat does this mean, next to \uFFFC?' && m.images.length === 1 && m.images[0].type === 'image/png',
    `the engine gets the quote as a quote block, and the picture's mark where it was named (${JSON.stringify(m && { text: m.text, images: m.images.map((i) => i.type) })})`);
}

// > on a selection quotes it too; a quote the text doesn't name goes first
{
  await select('The page keeps the clock skew.');
  await page.keyboard.press('Shift+Period');
  await expectSoon(async () => await page.locator('#attach .thumb.quote').count() === 1, '> on a selection quotes it', 3000);
  const tall = await page.locator('#attach .thumb.quote').evaluate((e) => e.offsetHeight);
  check(tall < 40, `a one-line quote's tile is one line tall (${tall}px)`);
  await page.fill('#input', 'Why?');
  await page.keyboard.press('Enter');
  await expectSoon(() => seen(page.locator('.turn-q', { hasText: 'Why?' }).locator('.thumbs .ref-q', { hasText: 'The page keeps' }), 1000), 'a quote not named in the text goes before it (as q1)', 10000);
}

// a picture the text doesn't name goes first, and keeps its number in the request
{
  const took = await page.evaluate(async () => {
    const c = document.createElement('canvas'); c.width = c.height = 4;
    const png = await new Promise((r) => c.toBlob(r, 'image/png'));
    const dt = new DataTransfer();
    dt.items.add(new File([png], 'image.png', { type: 'image/png' }));
    const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    document.getElementById('input').dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  await expectSoon(async () => took && await page.locator('#attach .thumb').count() === 1, 'a picture in the row', 3000);
  await page.fill('#input', 'And this one?');
  await page.keyboard.press('Enter');
  const card = page.locator('.turn-q', { hasText: 'And this one?' });
  await expectSoon(async () => await card.locator('.thumbs .sent-thumb img').count() === 1 && (await card.locator('.thumbs .ref-label').textContent()) === 'p1', 'the picture shows before the text, with its number (p1)', 10000);
}

// a quote dragged from the row into the text is named where it lands; × takes it out of the row and the text
{
  await select('Every replayed event');
  await page.keyboard.press('Shift+Period');
  await page.fill('#input', 'About this: ');
  await page.locator('#attach .thumb.quote').dragTo(page.locator('#input'));
  await expectSoon(async () => /<q1>/.test(await value()) && await page.locator('#input .ref-q').count() === 1, `dragged into the box, the quote is named there (${JSON.stringify(await value())})`, 3000);
  await page.locator('#attach .thumb.quote button').click();
  check(await page.locator('#attach .thumb').count() === 0 && !/<q1>/.test(await value()) && await page.locator('#input .ref').count() === 0, `× takes it out of the row and out of the text (${JSON.stringify(await value())})`);
  await page.fill('#input', '');
}

// Ask aside: a side question (btw) with the selection quoted in its box
{
  const at = await select('The page keeps the clock skew');
  await page.mouse.click(at.x, at.y, { button: 'right' });
  await page.locator('.ctx-menu .ctx-item', { hasText: 'Ask aside' }).click();
  await expectSoon(async () => await page.locator('#btw .btw-input').evaluate((e) => e.value) === '> The page keeps the clock skew\n\n'
    && await page.locator('#btw .btw-input').evaluate((e) => e === document.activeElement), 'Ask aside opens a side question with the selection quoted, for the question', 3000);
  await page.locator('#btw .btw-close').click();
}

// copied from the box, a chip is its <q1>
{
  await select('Every replayed event');
  await page.keyboard.press('Shift+Period');
  await page.fill('#input', 'See <q1> now');
  await expectSoon(async () => await page.locator('#input .ref-q').count() === 1, 'the chip is in the box', 3000);
  await page.click('#input');
  await page.keyboard.press('ControlOrMeta+A');
  await expectSoon(async () => await page.locator('#input .ref-q.picked').count() === 1, 'selected, the chip shows it is in the selection', 2000);
  await page.keyboard.press('ControlOrMeta+C');
  check(await page.evaluate(() => navigator.clipboard.readText()) === 'See <q1> now', 'copied, the box\'s text names the quote as <q1>');
  await page.locator('#attach .thumb.quote button').click();
  await page.fill('#input', '');
}

// taken back from the queue, a message goes back into the input as it was typed: <q1> and the quote, not its text
{
  await page.fill('#input', 'Wait for go.txt. Then reply with just: done');
  await page.keyboard.press('Enter');
  await expectSoon(async () => !(await page.locator('#stop').isDisabled()), 'a turn that keeps the engine busy', 10000);
  await select('Every replayed event');
  await page.keyboard.press('Shift+Period');
  await page.fill('#input', '<q1>\nWhat about this?');
  await page.keyboard.press('Enter');
  await expectSoon(async () => await page.locator('.q-item').count() === 1 && await value() === '', 'sent while busy, it waits in the queue', 5000);
  await page.locator('.q-item .q-x').click();
  await expectSoon(async () => await value() === '<q1>\nWhat about this?' && await page.locator('#input .ref-q').count() === 1
    && /q1\s*Every replayed/.test(await page.locator('#attach .thumb.quote').textContent()), `taken back, it is <q1> and the quote again (${JSON.stringify(await value())})`, 5000);
  fs.writeFileSync(path.join(WORK, 'go.txt'), '');
  await expectSoon(async () => await page.locator('#stop').isDisabled(), 'the busy turn ends', 10000);
  await page.locator('#attach .thumb.quote button').click();
  await page.fill('#input', '');
}

// the other menus: a reply's paragraph, your message, and Shift for the browser's own
{
  await page.evaluate(() => getSelection().removeAllRanges());
  await page.locator('.md.assistant p', { hasText: 'Every replayed' }).first().click({ button: 'right' });
  let items = await menu();
  check(items.join('|') === 'Quote paragraph|Copy reply as Markdown', `on a reply: Quote paragraph, Copy reply as Markdown (${items})`);
  await page.keyboard.press('Escape');
  await page.locator('.turn-q-text').first().click({ button: 'right' });
  items = await menu();
  check(items[0] === 'Copy message' && items.includes('Branch from here') && items.some((t) => t.startsWith('Rewind to here')), `on your message: Copy message, Branch, Rewind (${items})`);
  await page.keyboard.press('Escape');
  await page.locator('.md.assistant p').first().click({ button: 'right', modifiers: ['Shift'] });
  check(await page.locator('.ctx-menu').count() === 0, 'Shift+right-click leaves the browser its own menu');
}

// at most 20 images, and 34 MB of them; what fits is attached, and sent whole
{
  const thumbs = () => page.locator('#attach .thumb').count(), note = (text) => seen(page.locator('.toast.note', { hasText: text }), 5000);
  const paste = (n, bytes) => page.evaluate(([n, bytes]) => {
    const dt = new DataTransfer();
    for (let i = 0; i < n; i++) dt.items.add(new File([new Uint8Array(bytes)], `${i}.png`, { type: 'image/png' }));
    document.getElementById('input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, [n, bytes]);
  await paste(8, 4.5 * 1024 * 1024);
  check(await note('at most 34 MB together'), 'images that are too much together: it says so as they are added');
  await expectSoon(async () => await thumbs() === 7, 'those that fit are attached', 10000);
  while (await thumbs()) await page.locator('#attach .thumb button').first().click();
  await paste(21, 8);
  check(await note('At most 20 images per message'), 'a 21st image: it says how many a message takes');
  await expectSoon(async () => await thumbs() === 20, 'the 20 are attached', 10000);
  await page.fill('#input', 'Reply with just: twenty');
  await page.keyboard.press('Enter');
  const m = await expectSoon(() => got().find((e) => e.text === 'Reply with just: twenty'), 'they are sent', 10000);
  check(m?.images.length === 20, `the engine gets all 20 (${m?.images.length})`);
}

await endSuite(S);
