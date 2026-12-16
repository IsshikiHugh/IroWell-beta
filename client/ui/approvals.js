// Approval and question cards in the open conversation.
import { h } from "./render.js";
import { fitArea, meta, $ } from "./shared.js";

export function createApprovals(context) {
  const { renderActivity, putText } = context;

  // ---------------------------------------------------------------- approvals

  // A pending question waits for your answer; anything else for your approval.
  function waitingLabel() {
    const open = context.view?.sid === context.current ? [...context.view.approvals.values()].filter((b) => !b.classList.contains('settled')) : [];
    return open.length && open.every((b) => b.querySelector('.q')) ? 'Waiting for your answer' : 'Waiting for your approval';
  }

  // The box of a request, in the card of the tool it is about (`tool`: its id), else in a card of its own (`title`).
  function placeApproval(rid, box, tool, title) {
    context.view.approvals.set(rid, box);
    context.view.unsettled++;
    renderActivity(); // "answer" or "approval"

    const api = tool && context.view.tools.get(tool);
    if (api && context.view.turn && !context.view.turn.sec.contains(api.card)) {
      // Its card is in an earlier turn (a background subagent's, asking after the conversation went on): the request
      // is answered here, at the end, in a copy of that card named by its subagent; the card itself is only marked.
      api.card.classList.add('asking');
      box.origin = api.card;
      const card = h('div', 'tool asking ask-copy open'), head = api.card.querySelector(':scope > .tool-head').cloneNode(true);
      const agent = context.view.tools.get(api.card.parentElement?.closest('.tool')?.dataset.id);
      if (agent) head.querySelector('.tool-name')?.before(h('span', 'ask-from', `${agent.label} ·`));
      const body = api.card.querySelector(':scope > .tool-body').cloneNode(true);
      body.querySelector(':scope > .children')?.remove();
      const approval = h('div', 'tool-approval');
      approval.append(box);
      card.append(head, body, approval);
      putText(card);
      context.regroup(api.card);
    } else if (api) {
      api.setApproval(box);
      // A subagent's card is inside its Agent card (closed, in a folded group): every card around it opens.
      for (let p = api.card.parentElement?.closest('.tool'); p; p = p.parentElement?.closest('.tool')) context.view.tools.get(p.dataset.id)?.expand();
      context.regroup(api.card);
    } else { // no card to attach to: show it on its own
      const card = h('div', 'tool asking');
      card.append(h('div', 'tool-head', title), box);
      putText(card);
    }
  }


  // An answered question stays as you left it: the picked options stay selected, your own text stays
  // (read-only). The selection is rebuilt from the answers, so a replayed history shows it too.
  function showAnswers(box, questions, answers) {
    box.querySelectorAll('.q').forEach((qbox, qi) => {
      let rest = String(answers[questions[qi]?.question] ?? '');
      const has = (label) => (', ' + rest + ', ').includes(', ' + label + ', ');
      for (const inp of qbox.querySelectorAll('.opt input')) {
        inp.checked = !!inp.value && has(inp.value);
        if (inp.checked) rest = (', ' + rest + ', ').replace(', ' + inp.value + ', ', ', ').slice(2, -2);
      }
      const other = qbox.querySelector('.other');
      if (other) other.value = rest.trim();
    });
    box.querySelectorAll('input, textarea').forEach((i) => (i.disabled = true));
    box.querySelectorAll('.other').forEach(fitArea);
  }

  function finishApproval(e) {
    const box = context.view.approvals.get(e.rid);
    if (!box) return;
    const card = box.closest('.tool');
    // Answered, it can fold away to its one-line head (never before: an open question must stay visible).
    const fold = (cls, verdict) => {
      card.classList.add('answered');
      card.querySelector('.tool-head')?.append(h('span', cls, verdict));
      card.querySelector('.tool-head')?.addEventListener('click', () => card.classList.toggle('folded'));
    };
    if (e.answers && box.querySelector('.q')) {
      showAnswers(box, box.questions || [], e.answers);
      box.querySelector('.btns')?.remove();
      if (card) fold('ask-done', '✓ answered');
    } else if (box.querySelector('.q') && !e.allow) {
      // Not answered (Skip): the questions stay, greyed, with what became of them; replaced by
      // the verdict alone, what Claude had asked was gone from the page.
      for (const el of box.querySelectorAll('input, textarea, button')) el.disabled = true;
      box.querySelector('.btns')?.remove();
      box.classList.add('unanswered');
      const verdict = e.verdict || (e.cancelled ? '✗ cancelled' : '✗ skipped');
      if (card) fold('ask-done skipped', verdict); // (it folds as an answered one does)
      else box.append(meta(verdict, 'warn'));
    } else {
      // (cancelled: nobody answered it, the turn was stopped or the session ended)
      const verdict = e.verdict || (e.cancelled ? '✗ cancelled' : !e.allow ? '✗ denied' : e.answers ? '✓ answered' : e.always ? '✓ always allowed' : '✓ allowed');
      if (card?.classList.contains('ask-copy')) { // (the copy at the end folds to its head and the verdict, as an answered question does)
        card.classList.add('answered', 'folded');
        card.querySelector('.tool-head').append(h('span', e.allow ? 'ask-done' : 'ask-done skipped', verdict));
        card.querySelector('.tool-head').addEventListener('click', () => card.classList.toggle('folded'));
        box.replaceChildren(); // (its head says it; opened, it shows what was asked)
      } else box.replaceChildren(meta(verdict, e.allow ? 'ok' : 'warn'));
    }
    if (!box.classList.contains('settled')) context.view.unsettled--;
    box.classList.add('settled');
    card?.classList.remove('asking');
    if (card) context.regroup(card);
    if (box.origin) { // (the card it was about, in its earlier turn)
      box.origin.classList.remove('asking');
      context.regroup(box.origin);
    }
    // (the button pressed went with its box: the keys go back to the input, not to the page)
    if (document.activeElement === document.body && !$('modal') && !context.input.disabled && context.view.sid === context.current) context.input.focus({ preventScroll: true });
  }

  return {
    waitingLabel,
    placeApproval,
    finishApproval
  };
}
