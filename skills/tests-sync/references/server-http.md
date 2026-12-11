# Guide: server request-level tests

Applies only when the repo already has `supertest` (check `package.json` devDependencies and the neighbouring tests). If it does not, do not add it:
cover the file with `server.md` unit tests instead and record "supertest would help" as a `choices` line.

Applies to routes, request validation, exception filters and serialisation: behaviour you can only see through a request. Read the repo's neighbouring
tests first (how they build the app, how they stub providers); their style wins over this guide. Every case you keep needs at least one assertion on an
outcome (response status and body). A snapshot is never the only assertion.

## Rules

- **Build the app from the module.** `Test.createTestingModule({ imports: [TheModule] })`, override the I/O providers with
  `.overrideProvider(Dep).useValue(...)`,
  then `app = module.createNestApplication(); await app.init()`. Apply the same global pipes/filters `main.ts` applies, or the test checks a different app.
- **One app per file.** Create it in `beforeAll`, close it in `afterAll` (`await app.close()`). Do not build an app per case.
- **Drive with supertest on the HTTP server:** `request(app.getHttpServer()).post('/x').send(body)`. Never listen on a fixed port.
- **Assert status and body.** `expect(res.status).toBe(400)` and the error message or field named; for success, the response body, not just 200.
- **Aim each case at a named uncovered branch**: a validation failure, a 404, a filter's mapped error, a guard's 401/403. Cover error paths before another
  happy path.
- **Mirror case for every rule.** A route that rejects a bad body needs a good body that returns 2xx.
- **No real network, no real data.** Overridden providers return fixtures; fs only in a tmpdir.
- **Never assert a bug.** Never assert the wrong result: a case that fails because the product is wrong is not kept; report it in the pass's result as
  `product bug: <file>: <case> — <what is wrong>`.

## Good

```ts
it('rejects a body without a name: 400 naming the field', async () => {
  const res = await request(app.getHttpServer()).post('/projects').send({});
  expect(res.status).toBe(400);
  expect(res.body.message).toEqual(expect.arrayContaining([expect.stringContaining('name')]));
});
```

## Padding (do not write)

```ts
it('responds', async () => {
  await request(app.getHttpServer()).get('/health'); // no assertion at all
});
it('returns something', async () => {
  const res = await request(app.getHttpServer()).get('/projects');
  expect(res.body).toMatchSnapshot();                // snapshot as the only assertion
});
```
