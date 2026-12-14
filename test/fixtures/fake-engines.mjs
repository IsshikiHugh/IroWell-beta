// The engines of the suites that test IroWell itself (IRO_TEST_ENGINES: the daemon loads this), all fakes
// (server/engines/fake): `fake-a` can do everything, `fake-b` only what is required, and `no-<feature>` everything but
// that one (IRO_FAKE_ENGINES: only these, by id, with commas). IRO_FAKE_ENGINE_SCRIPT: a module with a suite's own rules, read afresh each turn.
import { FEATURES } from '../../server/engines/contract.mjs';
import { fakeEngine } from '../../server/engines/fake/index.mjs';

const optional = Object.keys(FEATURES).filter((f) => !FEATURES[f].required);
const script = process.env.IRO_FAKE_ENGINE_SCRIPT || [];
const all = [
  fakeEngine({ script }),
  fakeEngine({ id: 'fake-b', label: 'Fake B', without: optional, script }),
  ...optional.map((f) => fakeEngine({ id: `no-${f}`, label: `No ${f}`, without: { [f]: `this fake has no ${f}` }, script })),
];
const only = process.env.IRO_FAKE_ENGINES?.split(',');
export default only ? all.filter((e) => only.includes(e.id)) : all;
