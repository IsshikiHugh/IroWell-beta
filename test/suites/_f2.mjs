// What the fake Claude of layout, commands, statusline and btw shares: long canned answers.

// `n` numbered one-line facts about `topic` (a long answer to scroll through).
export const facts = (n, topic) => Array.from({ length: n }, (_, i) =>
  `${i + 1}. Fact ${i + 1} about ${topic}: one plain sentence, long enough to fill most of a line in the feed.`).join('\n');

