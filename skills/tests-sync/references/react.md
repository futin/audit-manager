# Guide: React components and hooks

## Research

Date: 2026-12-11. Every source below was fetched and read in full or in the cited section. Docs from
`https://raw.githubusercontent.com/testing-library/testing-library-docs/main/docs/`:

- `queries/about.mdx`, "Priority": the order is `getByRole` (with `name`, "top preference for just about everything"), `getByLabelText`, `getByPlaceholderText`,
  `getByText`, `getByDisplayValue`; then semantic `getByAltText`, `getByTitle`; `getByTestId` last, only when role or text cannot match. Also: `screen` is the
  recommended way to query; `getBy` throws, `queryBy` returns null (use it to assert absence), `findBy` returns a promise.
- `user-event/intro.mdx`: `fireEvent` dispatches one DOM event, `user-event` simulates a whole interaction (focus, key and input events); call
  `userEvent.setup()` before render and use the instance's methods, which are async (`await user.click(...)`). `fireEvent` stays right when one concrete
  event is
  all the test needs.
- `dom-testing-library/api-async.mdx`: `findBy` = `getBy` + `waitFor`; `waitFor` retries its callback until it stops throwing or times out, so keep it to a
  single assertion and no side effects.
- `guide-disappearance.mdx`: async utilities return promises and must be awaited; `waitForElementToBeRemoved` (or `waitFor` with `queryBy`) for things that go
  away.
- jsdom `README.md` (`https://raw.githubusercontent.com/jsdom/jsdom/main/README.md`), "Unimplemented parts of the web platform": no navigation (assigning
  `location.href` only logs a "not implemented" jsdomError and nothing changes) and no layout (`getBoundingClientRect` and `offsetTop` return zeros), and
  many other
  APIs are missing.
- This repo: `jest.config.ts` (jsdom via a `@jest-environment jsdom` docblock; `@testing-library/react` and `jest-dom` in `package.json`, no `user-event`),
  `test/client/finding-modal.test.tsx` (`afterEach(cleanup)`, role/text queries, fixtures from `test/fixtures`), `test/client/state-view.test.tsx` (global
  `fetch`
  replaced by `jest.fn`), `test/client/board-settings-hook.test.tsx` (`renderHook`).
- lookout (read-only, `/Users/andrejajevtic/Documents/custom-projects/lookout`): `jest.config.ts` has a `client` project with `testEnvironment: 'jsdom'`,
  `setupFilesAfterEnv: client/src/test-setup.ts`, CSS modules mapped to `identity-obj-proxy`; `client/src/App.test.tsx` uses `render`/`screen` and
  installs a fake
  `EventSource` on `globalThis` because jsdom has none. No `user-event`, no MSW.

## Applies to

A worklist file that is a React component or hook. Read the repo's neighbouring tests first (how they render, what they stub, whether the file opts into
jsdom with a docblock or a project config); their style wins over this guide. Every case you keep needs at least one assertion on an outcome (rendered
text or role, a call made on a boundary mock, a hook's returned value). A snapshot is never the only assertion.

## Rules

- **Query as a user would, in the documented priority:** `getByRole` with `name` first, then `getByLabelText`, `getByPlaceholderText`, `getByText`,
  `getByDisplayValue`; `getByAltText`/`getByTitle` next; `getByTestId` only when nothing else fits. Query through `screen`. Never by class name or DOM path.
  Use `queryBy` to assert something is absent, `getBy` otherwise.
- **Assert what the user sees:** text, roles, `disabled`, `aria-*` state. Never assert component state, props of a child, or class names.
- **Drive with `fireEvent`**, or `user-event` only if the repo already has it (check `package.json`; never add it). After `fireEvent`, assert the
  visible result.
- **Async:** always `await` the async utilities. `await screen.findByText(...)` for anything that appears later; `waitFor` for a non-DOM check (a mock was
  called), with one assertion and no side effects in the callback (it may run several times); `waitForElementToBeRemoved` for disappearance. Never
  `setTimeout`-sleep.
- **Mock data at the boundary only:** the module that fetches (`jest.mock('../api')`) or `global.fetch = jest.fn(...)`. Never mock the component under test
  or its presentational children. Restore globals (`fetch`, `EventSource`) in `afterEach`.
- **Hooks with `renderHook`;** wrap state changes in `act`, assert `result.current`.
- **Clean up:** `afterEach(cleanup)` if the repo's tests do it (automatic with some setups).
- **Aim each case at a named uncovered branch:** the empty state, the error state, the disabled path, the other side of a conditional. Cover error and empty
  states before another happy path. Mirror case for each rule (shown when X, hidden when not X).
- **jsdom has no layout and no navigation.** Layout getters return zeros, so do not test sizes, scrolling or overflow; assigning `location.href` does
  nothing, so
  assert the call that would navigate, not the arrival. Stub other missing browser APIs (`EventSource`, observers) in the test, locally, and verify by running.
- **Never assert a bug.** Never assert the wrong result: a case that fails because the product is wrong is not kept; report it in the pass's result as
  `product bug: <file>: <case> — <what is wrong>`.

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
