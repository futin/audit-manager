# audit-manager

- `skills/audit/` scripts are zero-dependency Node ESM (built-ins only), and so is anything the skill runs. App dependencies (server, client,
  shared, bin) live in the root `package.json`; nothing under `skills/` may import them.
- Tests: `pnpm test` runs both suites — `node --test` over `skills/audit/test/*.test.mjs` (fixture repos built in tmpdirs via
  `skills/audit/test/helpers.mjs`) and Jest for `server/` and `client/`.
- Every CLI resolves `process.argv[1]` through `fs.realpathSync` before comparing with `import.meta.url`: the skill is reached through a symlink.
- Authored prose (comments, docs) wraps at 160 columns; commit bodies at 72.
- `skills/audit/references/dimensions.md` is the auditors' contract — change it only with a spec.
