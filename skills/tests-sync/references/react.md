# Guide: React components and hooks

## Research

Date: 2026-12-11. Sources actually read for this guide:

- testing-library.com/docs/guiding-principles: tests should resemble how the software is used; deal with DOM nodes, not component instances.
- testing-library.com/docs/queries/about: query kinds (`getBy` throws, `queryBy` returns null, `findBy` awaits); `findBy` = `getBy` + `waitFor`,
  default 1000 ms.
  (The page defers to its "priority" guide; I did not read that page. The role > label > text > test-id order below is the standard documented order,
  stated from memory of that guide.)
- testing-library.com/docs/user-event/intro: `user-event` v14 simulates full interactions (`userEvent.setup()` before render); `fireEvent` dispatches a
  single DOM event and is the lightweight option.
- testing-library.com/docs/dom-testing-library/api-async: `findBy*` and `waitFor` for changes that are not immediate.
- This repo: `jest.config.ts` (jsdom via a `@jest-environment jsdom` docblock; `@testing-library/react` + `jest-dom`, no `user-event`),
  `test/client/finding-modal.test.tsx` (`afterEach(cleanup)`, role/text queries, fixtures from `test/fixtures`), `test/client/state-view.test.tsx` (global
  `fetch` replaced by `jest.fn`), `test/client/board-settings-hook.test.tsx` (`renderHook`).
- lookout (read-only, `/Users/andrejajevtic/Documents/custom-projects/lookout`): `jest.config.ts` has a `client` project with `testEnvironment: 'jsdom'`,
  `setupFilesAfterEnv: client/src/test-setup.ts`, CSS modules mapped to `identity-obj-proxy`; `client/src/App.test.tsx` uses `render`/`screen` and installs a
  fake `EventSource` on `globalThis` because jsdom has none. No `user-event`, no MSW.
- jsdom limits: I did not fetch jsdom's docs. What the two repos show: no `EventSource`; no layout (sizes are 0, so nothing "fits" or "overflows"); CSS
  is not applied by a mapped stub. I did not verify other gaps (`matchMedia`, `IntersectionObserver`, `ResizeObserver`); check by running before
  relying on them.

## Applies to

A worklist file that is a React component or hook. Read the repo's neighbouring tests first (how they render, what they stub, whether the file opts into
jsdom with a docblock or a project config); their style wins over this guide. Every case you keep needs at least one assertion on an outcome (rendered
text or role, a call made on a boundary mock, a hook's returned value). A snapshot is never the only assertion.

## Rules

- **Query as a user would:** by role (with `name`), then label, then text; a test-id only when nothing else fits. Never by class name or DOM path.
- **Assert what the user sees:** text, roles, `disabled`, `aria-*` state. Never assert component state, props of a child, or class names.
- **Drive with `fireEvent`**, or `user-event` only if the repo already has it (check `package.json`; never add it). After `fireEvent`, assert the
  visible result.
- **Async:** `await screen.findByText(...)` or `waitFor` for anything that appears later; never `setTimeout`-sleep. Prefer `findBy` over `waitFor` + `getBy`.
- **Mock data at the boundary only:** the module that fetches (`jest.mock('../api')`) or `global.fetch = jest.fn(...)`. Never mock the component under test
  or its presentational children. Restore globals (`fetch`, `EventSource`) in `afterEach`.
- **Hooks with `renderHook`;** wrap state changes in `act`, assert `result.current`.
- **Clean up:** `afterEach(cleanup)` if the repo's tests do it (automatic with some setups).
- **Aim each case at a named uncovered branch:** the empty state, the error state, the disabled path, the other side of a conditional. Cover error and empty
  states before another happy path. Mirror case for each rule (shown when X, hidden when not X).
- **jsdom has no layout.** Do not test sizes, scrolling or overflow; do not claim a visual result. Stub missing browser APIs in the test, locally.
- **Never assert a bug.** A wrong render is reported (spec §4.5), not pinned.

## Good

```tsx
it('shows the error and keeps Save disabled when the load fails', async () => {
  global.fetch = jest.fn().mockRejectedValue(new Error('down'));
  render(<Settings />);
  expect(await screen.findByRole('alert')).toHaveTextContent('down');
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
});
```

## Padding (do not write)

```tsx
it('renders', () => {
  const { container } = render(<Settings />);
  expect(container).toMatchSnapshot();                 // snapshot as the only assertion
});
it('has a class', () => {
  render(<Settings />);
  expect(document.querySelector('.settings')).not.toBeNull(); // class name, no user-visible outcome
});
```
