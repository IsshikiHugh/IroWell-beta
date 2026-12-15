// What the fake engine answers in commands.mjs: its own /review, as a turn.
export default [
  { match: /^\/review\b/, steps: [{ text: 'Reviewed: Nothing to change.' }] },
];
