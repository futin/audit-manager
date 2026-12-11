# Guide: pure modules

Applies to a worklist file that is a pure module: no I/O, no framework, no timers or globals it owns (parsers, formatters, sorters, validators, reducers,
date and range maths). If the file reads the disk, the network or the clock, or is a Nest class or React component, use `server.md` or `react.md` instead.

Read the repo's neighbouring tests first (the test file of a sibling module, same runner, same helpers); their style wins over this guide. Every case you
keep needs at least one assertion on an outcome (a return value or a thrown error). A snapshot is never the only assertion.

## Rules

- **Aim each case at a named uncovered line or branch** from the baseline. A case whose target was already covered is padding; drop it.
- **Table-driven.** One `it.each` (or a loop over a `const cases` array) per function, one row per uncovered branch: `[name, input, expected]`. Do not copy
  and paste near-identical `it` blocks.
- **Mirror case for every rule.** For each input the function rejects, add the boundary-valid input it accepts, and the reverse: accept the edge (empty
  string, zero, the exact limit) as well as reject one step past it.
- **Error paths before more happy paths.** Throws, `null`/`undefined` returns, empty input, malformed input: cover these first. A second happy path through
  an already-covered branch adds nothing.
- **Assert the exact value.** `toEqual` on the full result, `toThrow('message fragment')` on errors. Not `toBeDefined()`, not `not.toThrow()` alone.
- **No mocks.** A pure module needs none. If you feel the need for one, the file is not a pure module; reclassify it.
- **Pin the clock by argument.** If a function takes `today`/`now`, pass a fixed value. Never read the real date in a test.
- **Never assert a bug.** Never assert the wrong result: a case that fails because the product is wrong is not kept; report it in the pass's result as
  `product bug: <file>: <case> — <what is wrong>`.

## Good

```ts
it.each([
  ['empty string', '', null],
  ['exact upper bound', '100', 100],        // mirror of the rejected case below
  ['one past the bound', '101', null],
])('parsePercent: %s', (_name, input, expected) => {
  expect(parsePercent(input)).toBe(expected);
});
```

## Padding (do not write)

```ts
it('works', () => {
  expect(parsePercent('50')).toBeDefined();   // no outcome; 50 was already covered
});
it('matches', () => {
  expect(parsePercent('7')).toMatchSnapshot(); // snapshot as the only assertion
});
```

Do not add a dependency to write these tests; use what the repo already has. If a helper library would help, record it as a `choices` line.
