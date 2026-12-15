// How the fake engine answers the messages other sessions send in test/suites/peers.mjs (only those: the sender's own
// "Use send_to_session …" names the same words).
export default [
  { match: /^<session-message>[^]*What is 6 times 7\?/, steps: [{ text: '42' }] },
  { match: /^<session-message>[^]*Answer slowly/, steps: [{ wait: 6000 }, { text: 'Late.' }] },
];
