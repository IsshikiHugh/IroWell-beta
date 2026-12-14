// The order a session's events come in, the same for every engine (the contract, ./contract.mjs, says what is in each).
// `follow()` gives a function that takes the events one by one and returns what is wrong with each (null: nothing):
//   - one turn at a time; each turn.start has one turn.end, and nothing of a turn comes before the one or after the other
//     (a subagent's steps may: it can run on in the background)
//   - an item ends once, by the end of its turn, as the kind it began as
//   - what came as deltas is the beginning of what the item ends with (an interrupted one may end short of it)
//   - a request is settled once, by the end of its turn
export function follow() {
  let turn = null, gone = false;
  const ended = new Set(), items = new Map(), asks = new Map(); // item id -> { turn, kind, parent, done, text }, request id -> { turn, done }
  const step = (e) => {
    if (gone) return `${e.type} after the session was gone`;
    switch (e.type) {
      case 'turn.start':
        if (turn) return `turn ${e.turn} starts while ${turn} runs`;
        if (ended.has(e.turn)) return `turn ${e.turn} starts again`;
        turn = e.turn;
        return null;
      case 'turn.end': {
        if (e.turn !== turn) return `turn ${e.turn} ends, though ${turn ? `${turn} runs` : 'none runs'}`;
        turn = null;
        ended.add(e.turn);
        if (e.how === 'failed' && !e.error) return `turn ${e.turn} failed without saying why`;
        const open = [...items].find(([, i]) => i.turn === e.turn && !i.done && !i.parent);
        if (open) return `turn ${e.turn} ends with item ${open[0]} open`;
        const asked = [...asks].find(([, a]) => a.turn === e.turn && !a.done);
        return asked ? `turn ${e.turn} ends with request ${asked[0]} open` : null;
      }
      case 'item': {
        const was = items.get(e.id);
        if (e.turn !== turn && !e.parent) return `item ${e.id} of turn ${e.turn}, ${ended.has(e.turn) ? 'which is over' : 'which did not start'}`;
        if (e.parent && !items.has(e.parent)) return `item ${e.id} is inside ${e.parent}, which did not start`;
        if (was?.done) return `item ${e.id} ${e.phase}s after its end`;
        if (was && e.phase === 'start') return `item ${e.id} starts again`;
        if (was && was.kind !== e.kind) return `item ${e.id} began as ${was.kind} and is ${e.kind} now`;
        if (!was && e.phase === 'update') return `item ${e.id} is updated before its start`;
        const now = was || { turn: e.turn, kind: e.kind, parent: e.parent || null, done: false, text: '' };
        now.done = e.phase === 'end';
        items.set(e.id, now);
        const whole = e.kind === 'tool' ? e.output : e.text;
        if (now.done && now.text && whole != null && !whole.startsWith(now.text)) return `item ${e.id} ends with another text than what was streamed`;
        return null;
      }
      case 'delta': {
        const i = items.get(e.item);
        if (!i) return `text for item ${e.item}, which did not start`;
        if (i.done) return `text for item ${e.item} after its end`;
        if (e.of !== { text: 'text', thinking: 'thinking', tool: 'output' }[i.kind]) return `${e.of} for item ${e.item}, which is ${i.kind}`;
        i.text += e.text;
        return null;
      }
      case 'ask':
        if (asks.has(e.id)) return `request ${e.id} is made again`;
        if (e.turn && e.turn !== turn) return `request ${e.id} of turn ${e.turn}, which does not run`;
        if (e.item && !items.has(e.item)) return `request ${e.id} is about item ${e.item}, which did not start`;
        asks.set(e.id, { turn: e.turn || null, done: false });
        return null;
      case 'ask.done': {
        const a = asks.get(e.id);
        if (!a) return `request ${e.id} is settled, and was never made`;
        if (a.done) return `request ${e.id} is settled twice`;
        a.done = true;
        return null;
      }
      case 'gone':
        gone = true;
        return turn ? `gone with turn ${turn} open` : null;
      default: return null;
    }
  };
  return step;
}
