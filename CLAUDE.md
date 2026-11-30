# audit-manager

- Scripts are zero-dependency Node ESM (built-ins only). Never add a `dependencies` entry to `package.json`.
- Tests: `npm test` (`node --test` over `skills/audit/test/*.test.mjs`). Fixture repos are built in tmpdirs via `skills/audit/test/helpers.mjs`.
- Every CLI resolves `process.argv[1]` through `fs.realpathSync` before comparing with `import.meta.url`: the skill is reached through a symlink.
- Authored prose (comments, docs) wraps at 160 columns; commit bodies at 72.
- `skills/audit/references/dimensions.md` is the auditors' contract — change it only with a spec.
