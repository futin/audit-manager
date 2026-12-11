# Guide: server units (Nest providers, guards, pipes, controllers)

Applies to a worklist file that is a Nest provider (service), guard, pipe, interceptor, filter or controller, tested by calling the class directly rather
than through HTTP. Request-level behaviour (routes, validation, status codes) is `server-http.md`.

Read the repo's neighbouring tests first (a sibling service's spec: how it builds the module, how it names mocks); their style wins over this guide. Every
case you keep needs at least one assertion on an outcome (a return value, a thrown error, a call made on a boundary mock). A snapshot is never the only
assertion.

## Rules

- **Build the module with `Test.createTestingModule`.** The real class under test goes in `providers`; every collaborator is replaced at the provider
  boundary with `{ provide: Dep, useValue: { method: jest.fn() } }` (or `useFactory`). Get the instance with `module.get(Class)`.
- **Mock only the boundary.** Repositories, HTTP clients, queues, the config service. Never mock the class under test, and never mock a sibling pure helper
  it calls: run it for real.
- **No real network.** A test that opens a socket or calls a live URL is wrong. Fake the client at the provider.
- **Filesystem only in a tmpdir.** Use `fs.mkdtempSync(path.join(os.tmpdir(), ...))`, write fixtures there, remove it in `afterEach`. Never read or write the
  repo's own tree or the user's home.
- **Aim each case at a named uncovered branch**: an error path (collaborator rejects, not-found, forbidden), a guard's deny, a pipe's reject. Cover error
  paths before another happy path.
- **Mirror case for every rule.** A guard that denies needs the matching case that allows; a pipe that rejects needs the valid input it passes through.
- **Assert on the boundary.** `expect(repo.save).toHaveBeenCalledWith(expected)` and the returned value; 
  `await expect(svc.run()).rejects.toThrow(NotFoundException)`.
- **Reset mocks between cases** (`jest.clearAllMocks()` in `afterEach` or build the module in `beforeEach`) so cases do not leak call counts.
- **Never assert a bug.** Never assert the wrong result: a case that fails because the product is wrong is not kept; report it in the pass's result as
  `product bug: <file>: <case> — <what is wrong>`.

## Good

```ts
it('rejects an unknown id without touching the repo write path', async () => {
  repo.find.mockResolvedValue(null);
  await expect(service.rename('nope', 'x')).rejects.toThrow(NotFoundException);
  expect(repo.save).not.toHaveBeenCalled();
});
```

## Padding (do not write)

```ts
it('is defined', () => {
  expect(service).toBeDefined();                // covers the constructor only
});
it('calls the repo', async () => {
  await service.rename('a', 'b');
  expect(repo.find).toHaveBeenCalled();         // no outcome asserted
});
```

Do not add a dependency (supertest, a mocking library) to write these tests. If one would help, record it as a `choices` line.
