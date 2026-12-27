// Message input, attachments, local history, and completion.
import { imeKey } from './render.js';
import { chipOf, refLabel, isQuote, IMAGE_ONLY, OBJ, mentionedSkills, composeMessage, requestTitle, fromParts, fromSent, mergeRefs, joinText, mergeSkills, tooManyImages, numberAttachments } from "./message.js";
import { richInput } from "./richinput.js";
import { $, alive, nativeId, nonce } from "./shared.js";
import { h, ago, fmtK } from "./render.js";
import { tell, ask } from "./dialog.js";
import { holdToRun } from "./hold.js";

export function createComposer(context) {
  const { localCommand, renderFeed, startPending, reopen, newDraft } = context;

  // ---------------------------------------------------------------- composer: send, images, /, @ and $ completion

  // The message's attachments, in the order they came: images ({ media_type, data (base64), url }) and quotes
  // ({ quote: the text, code: true for a piece of code }). Each has its number (n), which names it in the text
  // (<p1>, <q1>: a chip there, ui/richinput.js) and in the row above the box.
  let attachments = [];
  // A reference in the text: its number, and a taste of what it names (the picture, the quote's first words).
  const refChip = (a) => chipOf(refLabel(a), isQuote(a) ? { quote: a.quote } : { src: a.url });
  const input = richInput($('input'), { chip: (label) => { const a = attachments.find((x) => refLabel(x) === label); return a ? refChip(a) : null; } });
  let selectedSkills = []; // an engine's $skills: { name, path } on the execution host

  // ---- input history (↑/↓, like the terminal) and inline suggestions (→ to accept)

  const HISTORY_KEY = 'iro-input-history';
  // The browser's one list, which every tab adds to (null: storage can't be read).
  const storedHistory = () => { try { return JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]'); } catch { return null; } };
  let history = storedHistory() || [];
  let histIndex = null; // position while browsing with ↑/↓; null = editing a fresh draft
  let histList = []; // what ↑/↓ steps through: the open session's own messages, taken when browsing starts

  function remember(text) {
    text = text.trim();
    if (!text) return;
    history = (storedHistory() || history).filter((h0) => h0 !== text); // read again: what other tabs sent since stays
    history.push(text);
    if (history.length > 500) history = history.slice(-500);
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(history)); } catch {}
    // (also kept on the session: a command the page runs itself never becomes one of its messages)
    const s = context.sessions[context.current];
    if (s) (s.typed ||= []).push({ text, ts: Date.now() - context.skew });
    histIndex = null;
  }

  // ↑ recalls what was sent in this session (from any page or Slack, or before a reopen), oldest first,
  // each text once, at its last use.
  function sessionHistory(s) {
    if (!s) return [];
    const sent = (s.events || []).filter((e) => e.kind === 'user_text' && e.text && e.text !== IMAGE_ONLY).map((e) => ({ text: e.text.replaceAll(OBJ, '').trim(), ts: e.ts || 0 }));
    const all = [...sent, ...(s.typed || [])].sort((a, b) => a.ts - b.ts).map((x) => x.text).filter(Boolean);
    return all.filter((t, i) => all.lastIndexOf(t) === i);
  }

  function setInput(v) {
    input.value = v;
    selectedSkills = mentionedSkills(v, selectedSkills);
    input.setSelectionRange(v.length, v.length);
    updateGhost();
    fitInput();
  }

  // Grey text after the caret: Claude's predicted next prompt when the box is empty,
  // otherwise the most recent history entry that starts with what you typed.
  let ghostText = '';
  function updateGhost() {
    const v = input.value;
    ghostText = '';
    if (!input.disabled && popup.hidden && input.selectionStart === v.length && !v.includes('\n')) {
      if (!v) ghostText = context.sessions[context.current]?.suggestion || '';
      else {
        for (let i = history.length - 1; i >= 0; i--) {
          if (history[i].length > v.length && history[i].startsWith(v) && !history[i].includes('\n')) { ghostText = history[i].slice(v.length); break; }
        }
      }
    }
    const g = $('ghost');
    // (behind the box: a copy of what it shows, chips too, so the grey text starts where the text ends)
    g.replaceChildren(...(ghostText ? [...[...input.childNodes].map((n) => n.cloneNode(true)), h('span', 'g', ghostText)] : []));
    g.scrollTop = input.scrollTop;
    input.placeholder = !v && ghostText ? '' : input.dataset.placeholder;
  }
  input.dataset.placeholder = input.placeholder;
  input.addEventListener('scroll', () => { $('ghost').scrollTop = input.scrollTop; });
  input.addEventListener('keyup', (ev) => { if (ev.key.startsWith('Arrow') || ev.key === 'Home' || ev.key === 'End') updateGhost(); });
  input.addEventListener('click', updateGhost);

  function acceptGhost() {
    if (!ghostText) return false;
    setInput(input.value + ghostText);
    updateCompletion();
    return true;
  }

  function historyKey(ev) {
    const v = input.value, caret = input.selectionStart;
    if (ev.key === 'ArrowUp' && !v.slice(0, caret).includes('\n')) {
      // Only an empty box starts browsing: with text in it, ↑ just moves the caret.
      if (histIndex === 0 || (histIndex == null && v)) return false;
      if (histIndex == null) {
        histList = sessionHistory(context.sessions[context.current]);
        if (!histList.length) return false;
        histIndex = histList.length;
      }
      histIndex--;
      setInput(histList[histIndex]);
      return true;
    }
    if (ev.key === 'ArrowDown' && histIndex != null && !v.slice(caret).includes('\n')) {
      histIndex++;
      if (histIndex >= histList.length) { histIndex = null; setInput(''); }
      else setInput(histList[histIndex]);
      return true;
    }
    return false;
  }



  let sending = false; // a send waiting for the server: Enter again must not send it twice
  // (`forwarding`: forward mode has just begun, and what was typed goes first: to the session as it is, with no question)
  async function send({ forwarding = false } = {}) {
    const text = input.value;
    if (sending || (!text.trim() && !attachments.length) || !context.current || context.sessions[context.current]?.pending || (!forwarding && context.forwarded(context.sessions[context.current]))) return;
    const { text: composed, images, shown } = composeMessage(text, attachments);
    if ($('send').disabled && !localCommand(composed)) return void tell('Not connected to the server right now: what you typed stays here'); // (the input stays on while the connection is down)
    const why = tooManyImages(attachments, context.maxImages); // (messages taken back into one input can add up to more)
    if (why) return void tell(why);
    remember(composed.replaceAll(OBJ, ''));
    context.turns.sentAt = Date.now();
    const local = !forwarding && !images.length && localCommand(composed);
    if (local) { clearComposer(); return local(); }
    const sent = [...attachments];
    const body = composed.trim() ? composed : IMAGE_ONLY;
    const s = context.sessions[context.current], from = context.bufKey(context.current);
    const skills = mentionedSkills(text, selectedSkills);
    let ok;
    sending = true;
    try {
      if (s.draft) {
        // The first message is what creates the session. It shows as started at once (the message, its
        // row in the sidebar, titled as the server will title it); the server's session replaces it.
        const stand = context.current;
        s.pending = { kind: 'new', text: body, typed: text, images, shown, attachments: sent, skills, at: Date.now() };
        const title = s.keepTitle ? s.title : undefined;
        if (!title) s.title = requestTitle(body).slice(0, 60);
        s.lastActive = Date.now();
        clearComposer();
        context.renderList(); renderFeed();
        return void await startPending(stand, 'new', { engine: s.engine, cwd: s.cwd, title, text: body, images, shown, skills, settings: context.engines.picked(s) });
      } else {
        let sid = context.current;
        if (!alive(s)) {
          // Detached: reattach first, then send to the reattached session.
          const r = nativeId(s) && await reopen(s);
          if (!r) return;
          sid = r.sid;
        }
        const msg = { sid, text: body, images, shown, skills, messageId: nonce() };
        ok = await context.call('send', forwarding ? msg : { ...msg, cold: 'ask' });
        if (ok?.cold) {
          // Not sent: after an hour idle the cache of the conversation is gone (another engine's: it may be), and a long one costs a lot to write again.
          const { idle, tokens } = ok.cold;
          const how = await ask(`Idle for ${ago(Date.now() - idle).replace(' ago', '')}: the cached context has probably expired. Sending writes its ${fmtK(tokens)} tokens again.`,
            { ok: 'Send', also: 'Compact, then send' });
          if (!how) return; // (what was typed stays in the input)
          ok = await context.call('send', how === 'also' ? { ...msg, cold: 'compact' } : msg);
        }
      }
    } finally { sending = false; }
    // Only what was sent leaves the input: the send can take seconds (a reattach first), and what was
    // typed or pasted meanwhile stays. Moved to another session meanwhile: it leaves that session's
    // kept input instead.
    if (ok === undefined) return;
    if (context.bufKey(context.current) !== from) {
      const b = context.buffers[from];
      if (b?.text.startsWith(text)) {
        b.text = b.text.slice(text.length).replace(/^\s*\n/, '');
        b.attachments = b.attachments.filter((a) => !sent.includes(a));
        b.skills = mentionedSkills(b.text, b.skills || []);
        if (!b.text && !b.attachments.length) delete context.buffers[from];
      }
    } else if (input.value.startsWith(text)) {
      clearComposer(input.value.slice(text.length).replace(/^\s*\n/, ''), attachments.filter((a) => !sent.includes(a)));
    }
  }
  // The input after a send (or on another server): what is left of its text and images, none by default.
  function clearComposer(text = '', images = []) {
    input.value = text; attachments = images;
    selectedSkills = mentionedSkills(text, selectedSkills);
    if (!text) inputExpanded = false; // empty: back to the small box
    renderAttachments(); fitInput();
    hidePopup(); // (it draws the grey suggestion again too)
  }
  $('send').onclick = () => send();
  // Held for a second: forward mode on (or off again): see toggleForward.
  holdToRun($('send'), () => context.toggleForward(), { ms: 1000, ring: true, keys: false, when: context.canForward });
  // Stop (Ctrl+C). Right after a message is sent the server still holds it (a moment, before Claude gets it):
  // then Stop takes it back instead, out of the conversation and into the input again.
  $('stop').onclick = async () => {
    const sid = context.current, s = context.sessions[sid];
    const from = s && { engine: s.engine, cwd: s.cwd, title: s.keepTitle ? s.title : undefined, choice: s.choice, settings: s.settings };
    const r = await context.call('interrupt', { sid, reclaim: true });
    if (r?.unsent) gotUnsent(sid, r.unsent, from);
  };
  // A message the server took back (`unsent`: { text, images, first }) goes into session `sid`'s input, before
  // what was typed there since. The first message of a new session took the session with it: back to a draft
  // of its folder (`from`: the session's engine, folder and settings), with the message in its input.
  function gotUnsent(sid, { text = '', images = [], first, parts, skills }, from) {
    if (images?.length && text === IMAGE_ONLY) text = '';
    if (!first || !from) return putBackInto(sid, text, images, [], parts, skills);
    let typed = '', typedImages = [];
    if (context.current === sid || context.current == null) { typed = input.value; typedImages = attachments; clearComposer(); }
    newDraft(from.cwd, from, from.title);
    putBackInto(context.current, text, images, [], parts);
    if (typed.trim() || typedImages.length) putBack(typed, typedImages); // (what was typed since: after it)
  }
  // Text and images handed back to session `sid`'s input, before what is in it (`extra`: images already
  // attached, after those); the caret goes to the end of what came back.
  // (`parts`: the messages as the server hands them back, each as it was typed when it can say: see fromParts)
  function putBackInto(sid, text = '', images = [], extra = [], parts, skills = []) {
    const was = parts?.length ? fromParts(parts) : fromSent(text, images);
    putBackAt(sid, { text: was.text, attachments: mergeRefs(was.list, extra).list, skills }, { caret: true });
  }
  // `back` ({ text, attachments, skills }: its attachments numbered as its text names them) into session `sid`'s
  // input: before what is in it, or after it (`after`). The open session's input is drawn again (`caret`: the caret
  // goes to the end of what came back); another session's is kept for it.
  function putBackAt(sid, back, { after = false, caret = false } = {}) {
    const open = context.current === sid, k = context.bufKey(sid), had = open ? { text: input.value, attachments, skills: selectedSkills } : context.buffers[k] || {};
    const [a, b] = after ? [had, back] : [back, had];
    const m = mergeRefs(a.attachments || [], b.attachments || [], b.text || '');
    if (!open) return void (context.buffers[k] = { text: joinText(a.text, m.text), attachments: m.list, skills: mergeSkills(a.skills, b.skills) });
    if (!after) input.value = joinText(a.text, m.text);
    else if (m.text) input.value = input.value.trim() ? `${input.value.replace(/\s+$/, '')}\n\n${m.text}` : m.text;
    attachments = m.list;
    selectedSkills = mergeSkills(a.skills, b.skills);
    renderAttachments(); fitInput(); updateGhost();
    if (!caret) return;
    input.focus();
    const at = back.text.trim() ? back.text.length : 0;
    input.setSelectionRange(at, at);
  }

  const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp)$/; // what Claude takes
  const reading = new WeakMap(); // an input's attachments -> the images still being read into it: { count, bytes }
  function addImageFile(file) {
    if (!IMAGE_TYPES.test(file.type)) return;
    if (file.size > 5 * 1024 * 1024) return tell(`${file.name || 'image'} is larger than 5 MB`);
    const into = attachments, busy = reading.get(into) || { count: 0, bytes: 0 }; // the session it was added to, even if you move on meanwhile
    const more = { count: busy.count + 1, bytes: busy.bytes + file.size }; // (several dropped at once: the ones still read count too)
    const why = tooManyImages(into, context.maxImages, more);
    if (why) return tell(why);
    reading.set(into, more);
    const reader = new FileReader();
    reader.onload = () => {
      const url = reader.result;
      into.push({ media_type: file.type, data: url.slice(url.indexOf(',') + 1), url });
      numberAttachments(into);
      if (into === attachments) { renderAttachments(); fitInput(); }
    };
    reader.onloadend = () => { const { count, bytes } = reading.get(into); reading.set(into, { count: count - 1, bytes: bytes - file.size }); };
    reader.readAsDataURL(file);
  }
  // Images pasted or dropped into the input: those Claude takes are attached; when none is, it says so.
  const imageFiles = (files) => [...(files || [])].filter((f) => f.type.startsWith('image/'));
  function addImages(files) {
    const why = context.engines.missing(context.sessions[context.current], 'input.images');
    if (why) return tell(`No images here: ${why}`);
    const ok = files.filter((f) => IMAGE_TYPES.test(f.type));
    if (!ok.length) return tell(`Images of type ${files[0].type.slice(6)} can't be attached (PNG, JPEG, GIF or WebP)`);
    ok.forEach(addImageFile);
  }
  // A message taken back (from the queue, or by a rewind) goes into the input, after anything already there.
  // (`images`: a sent message's, or attachments kept in another input)
  function putBack(text = '', images = [], parts, skills = []) {
    const was = parts?.length ? fromParts(parts) : fromSent(text, images);
    putBackAt(context.current, { text: was.text, attachments: was.list, skills }, { after: true });
  }
  // The row above the box: each attachment with its number. Dragged into the text, it is named there (the
  // browser drops its <p1> as text, and the box makes the chip).
  function renderAttachments() {
    const row = $('attach');
    numberAttachments(attachments);
    row.replaceChildren(...attachments.map((a) => {
      const label = refLabel(a);
      const t = h('div', isQuote(a) ? 'thumb quote' : 'thumb');
      t.draggable = true;
      t.ondragstart = (ev) => { ev.dataTransfer.setData('text/plain', `<${label}>`); ev.dataTransfer.effectAllowed = 'copy'; t.classList.add('dragging'); };
      t.ondragend = () => t.classList.remove('dragging');
      if (isQuote(a)) {
        const sum = h('div', 'quote-sum' + (a.code ? ' code' : ''));
        sum.append(h('span', 'ref-label', label), document.createTextNode(a.quote.replace(/\s+/g, ' ').trim()));
        t.title = a.quote.slice(0, 2000);
        t.append(sum);
      } else {
        const img = h('img');
        img.src = a.url;
        img.draggable = false;
        t.append(img, h('span', 'ref-label', label));
      }
      const x = h('button', null, '✕');
      x.title = `Remove ${label}`;
      x.setAttribute('aria-label', `Remove ${label}`);
      x.onclick = () => removeAttachment(a);
      t.append(x);
      return t;
    }));
    row.hidden = !attachments.length;
    input.redraw();
  }
  // Gone from the message: from the row, and from the text where it was named.
  function removeAttachment(a) {
    const token = `<${refLabel(a)}>`;
    attachments.splice(attachments.indexOf(a), 1);
    if (input.value.includes(token)) {
      const at = input.selectionStart, v = input.value;
      const before = v.slice(0, at).split(token).length - 1;
      input.value = v.split(token).join('');
      input.setSelectionRange(Math.max(0, at - before * token.length));
    }
    renderAttachments(); fitInput(); updateGhost();
  }
  // A quote of the conversation into the message (the right-click menu's Quote, or > on a selection).
  function addQuote(text, code = false) {
    text = String(text || '').replace(/^\s*\n/, '').replace(/\s+$/, '');
    if (!text.trim() || !context.current) return;
    attachments.push({ quote: text, ...(code ? { code: true } : {}) });
    renderAttachments(); fitInput(); updateGhost();
    if (!input.disabled) input.focus();
  }
  // A paste with text pastes the text: an app that copies text often adds a picture of it (Excel, Word,
  // Feishu, some voice input tools). Images are attached when there is no text, or the text is only their
  // file names (a file copied in Finder).
  input.addEventListener('paste', (ev) => {
    const files = imageFiles(ev.clipboardData?.files);
    if (!files.length) return;
    const text = ev.clipboardData.getData('text/plain').trim();
    if (text && text.split(/\s*\n\s*/).some((t) => !files.some((f) => f.name === t))) return;
    ev.preventDefault();
    addImages(files);
  });
  // Files dropped on the composer; dropped text goes into the input as the browser puts it there.
  const dropsFiles = (ev) => !!ev.dataTransfer?.types.includes('Files');
  $('composer').addEventListener('dragover', (ev) => { if (dropsFiles(ev)) ev.preventDefault(); });
  $('composer').addEventListener('drop', (ev) => {
    if (!dropsFiles(ev)) return;
    ev.preventDefault();
    const files = imageFiles(ev.dataTransfer.files);
    if (files.length) addImages(files);
    else tell('Only images can be attached (png, jpeg, gif, webp)'); // (a PDF or a .py dropped here went nowhere, without a word)
  });

  // Completion popup for /commands, @files and an engine's $skills
  const popup = $('popup');
  let pop = null; // { items, index, start, end }
  let completeTimer = 0;
  let completionVersion = 0;

  function hidePopup() { clearTimeout(completeTimer); completionVersion++; popup.hidden = true; pop = null; updateGhost(); }

  function popupNote(text) {
    pop = null;
    popup.replaceChildren(h('div', 'pop-note', text));
    popup.hidden = false;
    updateGhost();
  }

  function showPopup(items, start, end) {
    if (!items.length) return hidePopup();
    pop = { items, index: 0, start, end };
    drawPopup();
  }
  function drawPopup() {
    popup.innerHTML = '';
    pop.items.forEach((it, i) => {
      const row = h('div', 'pop-item' + (i === pop.index ? ' sel' : '') + (it.skill ? ' pop-skill' : '') + (it.off ? ' off' : ''));
      if (it.title) row.title = it.title;
      row.append(h('span', 'pop-main', it.label));
      if (it.desc) row.append(h('span', 'pop-desc', it.desc));
      row.onmousedown = (ev) => { ev.preventDefault(); pop.index = i; acceptPopup(); };
      popup.append(row);
    });
    popup.hidden = false;
    popup.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
    $('ghost').replaceChildren();
    ghostText = '';
  }
  function acceptPopup() {
    const it = pop.items[pop.index];
    const v = input.value;
    input.value = v.slice(0, pop.start) + it.insert + v.slice(pop.end);
    if (it.skill) selectedSkills = mergeSkills(selectedSkills, [it.skill]);
    const caret = pop.start + it.insert.length;
    input.setSelectionRange(caret, caret);
    hidePopup();
    fitInput();
    input.focus();
    if (it.again) updateCompletion(); // descended into a directory
  }

  async function commandsFor(sid) {
    const s = context.sessions[sid];
    if (!s) return [];
    return (await context.engines.commands(s)).filter((c) => !c.path);
  }
  // The page's own commands, then the session's (less those the page runs itself).
  async function allCommands(sid) {
    const local = Object.entries(context.LOCAL_COMMANDS).map(([name, c]) => ({ name, description: c.desc, argumentHint: c.hint || '', off: context.lacking(context.sessions[sid], c) }));
    local.push({ name: 'compact', description: 'Sum up the conversation so far, to free the context', argumentHint: '[what to keep]', off: context.engines.missing(context.sessions[sid], 'compact') });
    if (context.engines.skills(context.sessions[sid])) local.push({ name: 'skills', description: `Choose a skill of ${context.engines.of(context.sessions[sid])?.label || 'this engine'}` });
    return [...local, ...(await commandsFor(sid)).filter((c) => !local.some((l) => l.name === c.name)), ...(await ownSkills(sid))];
  }
  // IroWell's skills, as /irowell:<name> in every engine: one whose skills are named with $ lists them with its skills,
  // not its commands, so they are added here, the skill going with the message (an engine with no $ lists them itself).
  async function ownSkills(sid) {
    const s = context.sessions[sid];
    if (!context.engines.skills(s)) return [];
    return (await context.engines.commands(s)).filter((c) => c.path && c.name.startsWith('irowell:')).map((c) => ({ ...c, skill: { name: c.name, path: c.path } }));
  }

  let dismissed = null; // input text when the popup was closed with Esc; stays closed until it changes

  async function updateCompletion() {
    if (!context.current) return hidePopup();
    clearTimeout(completeTimer);
    const version = ++completionVersion, sid = context.current, host = context.serverId(), s = context.sessions[sid], engine = s.engine;
    const caret = input.selectionStart;
    const before = input.value.slice(0, caret);
    const stale = () => version !== completionVersion || context.current !== sid || context.serverId() !== host || s.engine !== engine || input.value.slice(0, input.selectionStart) !== before || input.value === dismissed;
    if (input.value === dismissed) return hidePopup();
    dismissed = null;
    const skill = context.engines.skills(s) && /(^|\s)\$([^\s$]*)$/.exec(before);
    if (skill) {
      const q = skill[2].toLowerCase(), found = (await context.engines.commands(s)).filter((c) => c.path && c.name.toLowerCase().includes(q));
      if (!found.length) { if (!stale()) popupNote(q ? 'No matching skills' : 'No skills here'); return; }
      if (!stale()) showPopup(found.map((c) => ({ label: '$' + c.name, insert: '$' + c.name + ' ', skill: { name: c.name, path: c.path }, desc: c.description, title: c.path })), caret - skill[2].length - 1, caret);
      return;
    }
    const slash = /^\/(\S*)$/.exec(before);
    if (slash) {
      const q = slash[1].toLowerCase();
      const exact = (c) => c.name.toLowerCase() === q || !!c.aliases?.some((a) => a.toLowerCase() === q);
      const cmds = (await allCommands(context.current))
        .filter((c) => c.name.toLowerCase().startsWith(q) || c.aliases?.some((a) => a.toLowerCase().startsWith(q)))
        .sort((a, b) => exact(b) - exact(a)) // "/usage" must not pick "/usage-credits"
        .slice(0, 50)
        .map((c) => ({ label: '/' + c.name + (c.argumentHint ? ' ' + c.argumentHint : ''), desc: c.off || c.description, off: !!c.off, insert: '/' + c.name + ' ', run: !c.argumentHint && !c.skill, ...(c.skill ? { skill: c.skill, title: c.path } : {}) }));
      if (!stale()) showPopup(cmds, 0, caret);
      return;
    }
    const at = /(^|\s)@([^\s@]*)$/.exec(before);
    if (at) {
      const q = at[2];
      const start = caret - q.length - 1;
      // The list shown is for the text before this: until the new one comes, it keeps only what still
      // matches (as the daemon matches: the letters in order), so Tab never puts in a stale entry.
      if (pop && !popup.hidden && pop.start === start && pop.items[0].insert.startsWith('@')) { // (a list of paths, for this @)
        const lq = q.toLowerCase();
        const fits = (it) => { let j = 0; for (const ch of it.label.toLowerCase()) if (ch === lq[j]) j++; return j === lq.length; };
        const items = pop.items.filter(fits);
        if (!items.length) { popup.hidden = true; pop = null; }
        else { pop = { items, index: Math.max(0, items.indexOf(pop.items[pop.index])), start, end: caret }; drawPopup(); }
      }
      clearTimeout(completeTimer);
      completeTimer = setTimeout(async () => {
        const paths = await context.call('complete', { sid: context.current, cwd: context.sessions[context.current]?.cwd, query: q }, { quiet: true });
        if (!paths || stale()) return;
        showPopup(paths.map((p) => ({ label: p, insert: '@' + p + (p.endsWith('/') ? '' : ' '), again: p.endsWith('/') })), start, caret);
      }, 120);
      return;
    }
    hidePopup();
  }

  input.addEventListener('input', () => {
    histIndex = null;
    selectedSkills = mentionedSkills(input.value, selectedSkills);
    if (!input.value) inputExpanded = false; // cleared: back to the small box
    updateCompletion(); updateGhost(); fitInput();
  });

  // The pill grows with its text up to about eight lines, then scrolls inside; the corner button
  // (shown from the third line on) opens a half-screen editor. No drag handle.
  let inputExpanded = false;
  function fitInput() {
    const line = parseFloat(getComputedStyle(input).lineHeight) || 21;
    const max = inputExpanded ? Math.round(window.innerHeight * 0.5) : Math.min(Math.round(line * 8 + 14), Math.round(window.innerHeight * 0.3));
    const min = Math.round(line + 14);
    input.style.height = '0px'; // measure the text alone ('auto' can keep the previous height)
    const need = input.value ? Math.max(min, input.scrollHeight + 2) : min + 2; // (empty: one line as a line of text takes, whatever the hint's length)
    input.style.height = `${inputExpanded ? max : Math.min(need, max)}px`;
    input.style.overflowY = need > max ? 'auto' : 'hidden';
    const btn = $('expandInput');
    btn.classList.toggle('expanded', inputExpanded);
    const roomy = inputExpanded || need > min + line * 1.5; // three lines or more
    btn.classList.toggle('show', roomy); // two lines need no editor of their own
    $('composer').classList.toggle('tall', inputExpanded || need > min + 4); // once it wraps, the pill becomes a rounded box
    $('composer').classList.toggle('roomy', roomy);
    btn.title = inputExpanded ? 'Shrink the input' : 'Expand the input (half screen)';
  }
  document.querySelector('.input-box').addEventListener('mousedown', (ev) => { if (ev.target.closest('#input, #expandInput')) return; ev.preventDefault(); input.focus(); });
  $('expandInput').onclick = () => { inputExpanded = !inputExpanded; fitInput(); input.focus(); };
  window.addEventListener('resize', fitInput);
  requestAnimationFrame(fitInput);

  function bindKeys() {
    input.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== input) hidePopup(); }, 150));
    input.addEventListener('keydown', (ev) => {
      if (imeKey(ev)) return; // the input method's (pinyin, kana…): choosing a candidate, not the popup or a send
      if (pop && !popup.hidden) {
        if (ev.key === 'ArrowDown') { ev.preventDefault(); pop.index = (pop.index + 1) % pop.items.length; return drawPopup(); }
        if (ev.key === 'ArrowUp') { ev.preventDefault(); pop.index = (pop.index + pop.items.length - 1) % pop.items.length; return drawPopup(); }
        if (ev.key === 'Enter' || ev.key === 'Tab') {
          ev.preventDefault();
          // Like the terminal: Enter on a command that takes no arguments, or on one typed in full, runs it; Tab only completes.
          const it = pop.items[pop.index], whole = it.insert?.startsWith('/') && input.value.trim() === it.insert.trim();
          acceptPopup();
          if (ev.key === 'Enter' && (it.run || whole)) send();
          return;
        }
        if (ev.key === 'Escape') { ev.preventDefault(); dismissed = input.value; return hidePopup(); }
      } else if (ev.key === 'Escape' && /^\/\S*$|(^|\s)[@$]\S*$/.test(input.value)) {
        dismissed = input.value; // popup may still be on its way
        hidePopup();
        ev.preventDefault(); // …so this Esc is about the popup, not a dialog behind it
      }
      if ((ev.key === 'ArrowUp' || ev.key === 'ArrowDown') && !ev.shiftKey && !ev.altKey && !ev.metaKey && historyKey(ev)) { ev.preventDefault(); return; }
      if ((ev.key === 'ArrowRight' || ev.key === 'Tab') && !ev.shiftKey && input.selectionStart === input.value.length && ghostText) {
        ev.preventDefault();
        acceptGhost();
        return;
      }
      if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); send(); }
    });
  }

  return {
    bindKeys,
    hidePopup,
    putBackInto,
    clearComposer,
    updateGhost,
    putBackAt,
    putBack,
    remember,
    renderAttachments,
    fitInput,
    gotUnsent,
    addQuote,
    setInput,
    updateCompletion,
    allCommands,
    send,
    get selectedSkills() { return selectedSkills; },
    set selectedSkills(value) { selectedSkills = value; },
    get input() { return input; },
    get attachments() { return attachments; },
    set attachments(value) { attachments = value; },
    get histIndex() { return histIndex; },
    set histIndex(value) { histIndex = value; },
    get inputExpanded() { return inputExpanded; },
    set inputExpanded(value) { inputExpanded = value; },
  };
}
