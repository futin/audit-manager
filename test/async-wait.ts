// How long Testing Library's `findBy…` and `waitFor` wait in the component suites. Its default of 1 s ran out in CI, where the suites run in parallel under
// coverage. A wait ends as soon as it succeeds, so only a failing one takes longer; it stays well under jest.config.ts's testTimeout, which would end the
// test without saying what was missing. Node suites have no DOM and skip this.
if (typeof document !== 'undefined') {
  const { configure } = require('@testing-library/react') as typeof import('@testing-library/react');
  configure({ asyncUtilTimeout: 10_000 });
}
