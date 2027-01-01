import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";

import { isFixturePath, isTestCodeFile, runCensus, securityScope } from "../census.mjs";
import { fileFindings } from "../census-findings.mjs";
import { lsFiles } from "../../docs-sync/tools/provenance.mjs";
import {
  cliEnv,
  docsSyncStamp,
  fakeBin,
  fakeGitPathEnv,
  isolatedPathDir,
  makeDocsSyncRepo,
  makeTmpRepo,
  N9_DOCS,
  N9_PLAN,
  withEnv,
} from "./helpers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CENSUS_PATH = path.join(__dirname, "..", "census.mjs");
const ONE_MB = 1024 * 1024;
const TOOL_SAMPLES = path.join(__dirname, "fixture-tools");

function runCensusCli(repoPath, env = cliEnv(), flags = [], cwd = undefined) {
  return spawnSync(process.execPath, [CENSUS_PATH, repoPath, ...flags], { encoding: "utf8", env, cwd });
}

test("inventory.fileCount counts every file in the fixture", () => {
  const { dir } = makeTmpRepo();
  const census = runCensus(dir);
  assert.equal(census.inventory.fileCount, 12);
});

test("inventory.locByLang has ts and tsx keys, tsx has at least one line", () => {
  const { dir } = makeTmpRepo();
  const census = runCensus(dir);
  assert.ok("ts" in census.inventory.locByLang, "expected a ts key in locByLang");
  assert.ok("tsx" in census.inventory.locByLang, "expected a tsx key in locByLang");
  assert.ok(census.inventory.locByLang.tsx >= 1);
});

test("inventory.biggestFiles is sorted descending by loc and capped at 20", () => {
  // 25 files longer than any the fixture has; the name order is the opposite of the size order.
  const added = Array.from({ length: 25 }, (_, i) => ({ path: `server/long${String(i).padStart(2, "0")}.ts`, loc: 1000 + i }));
  const { dir } = makeTmpRepo({
    mutate: (d) => {
      for (const f of added) fs.writeFileSync(path.join(d, f.path), "x\n".repeat(f.loc));
    },
  });
  assert.deepEqual(runCensus(dir).inventory.biggestFiles, added.toReversed().slice(0, 20));
});

test("oversize files are excluded from content scans but still counted", () => {
  const { dir } = makeTmpRepo({
    mutate: (repoDir) => {
      const bytes = Math.ceil(1.1 * ONE_MB);
      fs.writeFileSync(path.join(repoDir, "big.txt"), "x".repeat(bytes));
    },
  });
  const census = runCensus(dir);
  assert.equal(census.inventory.fileCount, 13);
  assert.equal(census.inventory.skippedForSize, 1);
  assert.ok(!("txt" in census.inventory.locByLang), "big.txt must not contribute a txt key");
});

test("the walker never enters node_modules", () => {
  const { dir } = makeTmpRepo({
    mutate: (repoDir) => {
      fs.mkdirSync(path.join(repoDir, "node_modules", "x"), { recursive: true });
      fs.writeFileSync(path.join(repoDir, "node_modules", "x", "y.js"), "console.log(1);\n");
    },
  });
  const census = runCensus(dir);
  assert.equal(census.inventory.fileCount, 12);
});

test("CLI contract: valid repo exits 0 with JSON, missing repo exits 1", () => {
  const { dir } = makeTmpRepo();

  const ok = runCensusCli(dir);
  assert.equal(ok.status, 0, ok.stderr);
  const parsed = JSON.parse(ok.stdout);
  assert.ok(typeof parsed.repo === "string" && parsed.repo.length > 0);
  assert.ok(typeof parsed.generatedAt === "string" && parsed.generatedAt.length > 0);

  const missing = runCensusCli(path.join(dir, "nope"));
  assert.equal(missing.status, 1);
});

test("fail-open: an unreadable file does not crash the census, and the other sections still report", (t) => {
  const readable = makeTmpRepo();
  const baseline = runCensus(readable.dir);
  const { dir } = makeTmpRepo({
    mutate: (repoDir) => {
      fs.chmodSync(path.join(repoDir, "server", "index.ts"), 0o000);
    },
  });

  const result = runCensusCli(dir);
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.ok(parsed.inventory, "expected inventory to still be present");
  for (const key of ["tests", "docs", "meta", "boundary", "security", "db", "loc"]) assert.ok(parsed[key], `expected ${key} to still be present`);
  assert.deepEqual(parsed.boundary.feDirs, baseline.boundary.feDirs);
  assert.deepEqual(parsed.boundary.beDirs, baseline.boundary.beDirs);
  assert.equal(parsed.inventory.fileCount, baseline.inventory.fileCount, "an unreadable file is still counted");

  // Root (or a filesystem that ignores modes) can still read the file, so the skip assertions only apply when it really is unreadable.
  let readableAnyway = true;
  try {
    fs.readFileSync(path.join(dir, "server", "index.ts"));
  } catch {
    readableAnyway = false;
  }
  if (readableAnyway) return t.skip("the process can read a mode-000 file (root?)");
  assert.equal(parsed.inventory.biggestFiles.some((f) => f.path === "server/index.ts"), false, "the unreadable file has no loc, so it is not ranked");
  assert.ok(parsed.inventory.locByLang.ts < baseline.inventory.locByLang.ts, "its lines are not counted");
});

test("boundary.feDirs includes client, boundary.beDirs includes server", () => {
  const { dir } = makeTmpRepo();
  const census = runCensus(dir);
  assert.ok(census.boundary.feDirs.includes("client"));
  assert.ok(census.boundary.beDirs.includes("server"));
});

test("boundary detects FE/BE packages nested under a monorepo container dir", () => {
  const { dir } = makeTmpRepo({
    mutate: (d) => {
      // A pnpm-style layout: `apps/` is a container with no manifest of its
      // own, and the real FE/BE packages live one level down.
      fs.mkdirSync(path.join(d, "apps", "web", "src"), { recursive: true });
      fs.mkdirSync(path.join(d, "apps", "api", "src"), { recursive: true });
      fs.writeFileSync(
        path.join(d, "apps", "web", "package.json"),
        JSON.stringify({ name: "web", dependencies: { react: "^18.0.0" } }),
      );
      fs.writeFileSync(path.join(d, "apps", "web", "src", "main.tsx"), "export const x = 1;\n");
      fs.writeFileSync(
        path.join(d, "apps", "api", "package.json"),
        JSON.stringify({ name: "api", dependencies: { fastify: "^4.0.0" } }),
      );
      fs.writeFileSync(path.join(d, "apps", "api", "src", "server.ts"), "export const y = 2;\n");
    },
  });
  const census = runCensus(dir);
  assert.ok(
    census.boundary.feDirs.includes("apps/web"),
    `expected apps/web in feDirs, got ${JSON.stringify(census.boundary.feDirs)}`,
  );
  assert.ok(
    census.boundary.beDirs.includes("apps/api"),
    `expected apps/api in beDirs, got ${JSON.stringify(census.boundary.beDirs)}`,
  );
});

// The folder names match no frontend or backend name pattern, so only the dependency in the manifest can place these packages.
for (const [dependency, side] of [
  ["react", "feDirs"], ["vue", "feDirs"], ["svelte", "feDirs"], ["@angular/core", "feDirs"],
  ["express", "beDirs"], ["fastify", "beDirs"], ["@nestjs/core", "beDirs"], ["koa", "beDirs"], ["@hapi/hapi", "beDirs"],
]) {
  test(`boundary.${side} holds a package known only by its ${dependency} dependency`, () => {
    const { boundary } = runCensus(writeRepo({
      "packages/portal/package.json": JSON.stringify({ name: "portal", dependencies: { [dependency]: "^1.0.0" } }),
      "packages/portal/src/main.ts": "export const x = 1;\n",
      "packages/plain/package.json": JSON.stringify({ name: "plain", dependencies: { lodash: "^4.0.0" } }),
      "packages/plain/src/main.ts": "export const y = 2;\n",
    }));
    const expected = { feDirs: [], beDirs: [], [side]: ["packages/portal"] };
    assert.deepEqual({ feDirs: boundary.feDirs, beDirs: boundary.beDirs }, expected);
  });
}

test("boundary does not promote a nested dir whose parent is itself a package", () => {
  const { dir } = makeTmpRepo({
    mutate: (d) => {
      // `client/` already has a manifest, so `client/api/` is a subdirectory of
      // one package, not a sibling package — promoting it would invent a
      // backend dir out of an ordinary source folder.
      fs.writeFileSync(
        path.join(d, "client", "package.json"),
        JSON.stringify({ name: "client", dependencies: { react: "^18.0.0" } }),
      );
      fs.mkdirSync(path.join(d, "client", "api"), { recursive: true });
      fs.writeFileSync(
        path.join(d, "client", "api", "package.json"),
        JSON.stringify({ name: "inner", dependencies: { fastify: "^4.0.0" } }),
      );
      // `lib/` has no manifest and neither does `lib/api/` — a plain source
      // tree must not be promoted either.
      fs.mkdirSync(path.join(d, "lib", "api"), { recursive: true });
      fs.writeFileSync(path.join(d, "lib", "api", "handler.ts"), "export const z = 3;\n");
    },
  });
  const census = runCensus(dir);
  assert.ok(
    !census.boundary.beDirs.includes("client/api"),
    `client/api must not be promoted, got ${JSON.stringify(census.boundary.beDirs)}`,
  );
  assert.ok(
    !census.boundary.beDirs.includes("lib/api"),
    `lib/api must not be promoted, got ${JSON.stringify(census.boundary.beDirs)}`,
  );
});

test("boundary.sharedTypeFiles includes shared/types.ts", () => {
  const { dir } = makeTmpRepo();
  const census = runCensus(dir);
  assert.ok(census.boundary.sharedTypeFiles.includes("shared/types.ts"));
});

test("boundary.crossImports finds both client->shared and server->shared hops", () => {
  const { dir } = makeTmpRepo();
  const census = runCensus(dir);
  const { crossImports, crossImportCount } = census.boundary;
  assert.ok(
    crossImports.some((c) => c.from === "server/index.ts" && c.to === "shared/types.ts"),
    "expected a server/index.ts -> shared/types.ts cross import",
  );
  assert.ok(
    crossImports.some((c) => c.from === "client/src/App.tsx" && c.to === "shared/types.ts"),
    "expected a client/src/App.tsx -> shared/types.ts cross import",
  );
  assert.ok(crossImportCount >= 2);
});

test("boundary.crossImports lists at most 50 hops while crossImportCount counts them all", () => {
  const { dir } = makeTmpRepo();
  const before = runCensus(dir).boundary.crossImportCount;
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(dir, "client", `Gen${i}.ts`), 'import type { T } from "../shared/types";\n');
  const { crossImports, crossImportCount } = runCensus(dir).boundary;
  assert.equal(crossImports.length, 50);
  assert.equal(crossImportCount, before + 60);
});

test("boundary.crossImports scans a .jsx file and follows a dotted specifier", () => {
  const { dir } = makeTmpRepo({
    mutate: (d) => {
      fs.writeFileSync(path.join(d, "client", "Card.jsx"), 'import { theme } from "../shared/theme.client";\n');
      fs.writeFileSync(path.join(d, "shared", "theme.client.ts"), "export const theme = {};\n");
    },
  });
  const edges = runCensus(dir).boundary.crossImports.filter((c) => c.from === "client/Card.jsx");
  assert.deepEqual(edges, [{ from: "client/Card.jsx", to: "shared/theme.client.ts" }]);
});

// Packages one level down, in the container folders `apps/` and `packages/`: neither has a manifest of its own.
const CONTAINER_LAYOUT = {
  "package.json": "{}\n",
  "apps/web/package.json": "{}\n",
  "apps/api/package.json": "{}\n",
  "packages/shared/package.json": "{}\n",
  "packages/ui-kit/package.json": "{}\n",
  "apps/web/src/a.ts":
    'import type { A } from "../../api/src/types";\nimport { b } from "./b";\nimport type { S } from "../../../packages/shared/src/types";\n',
  "apps/web/src/b.ts": "export const b = 1;\n",
  "apps/api/src/types.ts": "export type A = string;\n",
  "packages/shared/src/types.ts": "export type S = string;\n",
  "packages/ui-kit/src/x.ts": "export type X = string;\n",
  "libs/shared/y.ts": "export type Y = string;\n",
  "common/z.ts": "export type Z = string;\n",
};

test("boundary sees the seam between packages in a container folder, and a shared package there", () => {
  const { boundary } = runCensus(writeRepo(CONTAINER_LAYOUT));
  assert.deepEqual(boundary.crossImports, [
    { from: "apps/web/src/a.ts", to: "apps/api/src/types.ts" },
    { from: "apps/web/src/a.ts", to: "packages/shared/src/types.ts" },
  ]);
  assert.equal(boundary.crossImportCount, 2);
  // libs/shared has no package.json, so it is a folder of `libs`, not a package.
  assert.deepEqual(boundary.sharedTypeFiles, ["common/z.ts", "packages/shared/src/types.ts"]);
});

test("the fe-be scope holds a shared package in a container folder", () => {
  assert.deepEqual(runCensus(writeRepo(CONTAINER_LAYOUT)).scope["fe-be"].files, [
    "apps/api/src/types.ts", "apps/web/src/a.ts", "apps/web/src/b.ts", "common/z.ts", "packages/shared/src/types.ts",
  ]);
});

test("a folder with its own package.json is one package, so a shared folder in it is not a shared package", () => {
  const { boundary } = runCensus(writeRepo({ ...CONTAINER_LAYOUT, "packages/package.json": "{}\n" }));
  assert.deepEqual(boundary.sharedTypeFiles, ["common/z.ts"]);
});

test("a package inside a top-level shared folder is still shared", () => {
  const files = { "shared/contracts/package.json": "{}\n", "shared/contracts/a.ts": "export type A = string;\n", "server/b.ts": "export const b = 1;\n" };
  const census = runCensus(writeRepo(files));
  assert.deepEqual(census.boundary.sharedTypeFiles, ["shared/contracts/a.ts"]);
  assert.deepEqual(census.scope["fe-be"].files, ["server/b.ts", "shared/contracts/a.ts"]);
});

test("the fe-be scope holds every file of a top-level shared, common or types folder, and no root file of that name", () => {
  // No file here exports a type, so the scope rests on the folder name alone, not on boundary.sharedTypeFiles.
  const files = Object.fromEntries(
    ["client/c.ts", "server/s.ts", "shared/a.ts", "common/deep/b.ts", "types/c.ts", "lib/d.ts", "types.ts"].map((rel) => [rel, "export const x = 1;\n"]),
  );
  assert.deepEqual(runCensus(writeRepo(files)).scope["fe-be"].files, ["client/c.ts", "common/deep/b.ts", "server/s.ts", "shared/a.ts", "types/c.ts"]);
});

test("db.deps includes pg and excludes react", () => {
  const { dir } = makeTmpRepo();
  const census = runCensus(dir);
  assert.ok(census.db.deps.includes("pg"));
  assert.ok(!census.db.deps.includes("react"));
});

const npmManifest = (name) => JSON.stringify({ name: "app", dependencies: { [name]: "^1.0.0", lodash: "^4.0.0" } });
for (const [dep, manifest, content] of [
  ["prisma", "package.json", npmManifest("@prisma/client")],
  ["mongoose", "package.json", npmManifest("mongoose")],
  ["typeorm", "package.json", npmManifest("typeorm")],
  ["knex", "package.json", npmManifest("knex")],
  ["pg", "package.json", npmManifest("pg")],
  ["mysql2", "package.json", npmManifest("mysql2")],
  ["sequelize", "package.json", npmManifest("sequelize")],
  ["drizzle-orm", "package.json", npmManifest("drizzle-orm")],
  ["mongodb", "package.json", npmManifest("mongodb")],
  ["redis", "package.json", npmManifest("redis")],
  ["sqlalchemy", "requirements.txt", "fastapi==0.110.0\nsqlalchemy==2.0.0\n"],
  ["sqlalchemy", "requirements-dev.txt", "pytest\nsqlalchemy>=2\n"],
  ["sqlalchemy", "pyproject.toml", '[project]\nname = "app"\ndependencies = ["fastapi", "sqlalchemy>=2"]\n'],
  ["gorm", "go.mod", "module example.com/app\n\ngo 1.22\n\nrequire gorm.io/gorm v1.25.0\n"],
  ["diesel", "Cargo.toml", '[package]\nname = "app"\n\n[dependencies]\ndiesel = "2.1"\n'],
]) {
  test(`db.deps finds ${dep} in ${manifest}`, () => {
    assert.deepEqual(runCensus(writeRepo({ [`service/${manifest}`]: content })).db.deps, [dep]);
  });
}

test("db.dataFiles finds a gitignored SQLite file with its size and WAL size", () => {
  const { dir } = makeTmpRepo({
    git: true,
    mutate: (d) => {
      fs.writeFileSync(path.join(d, ".gitignore"), "server/data/\n");
      fs.mkdirSync(path.join(d, "server", "data"), { recursive: true });
      fs.writeFileSync(path.join(d, "server", "data", "app.sqlite"), Buffer.alloc(4096));
      fs.writeFileSync(path.join(d, "server", "data", "app.sqlite-wal"), Buffer.alloc(1000));
      fs.writeFileSync(path.join(d, "server", "data", "app.sqlite-shm"), Buffer.alloc(32));
    },
  });
  const census = runCensus(dir);
  assert.deepEqual(census.db.dataFiles, [{ path: "server/data/app.sqlite", bytes: 4096, walBytes: 1000 }]);
});

test("db.dataFiles skips node_modules, .codegraph and .worktrees, reports walBytes 0 without a sidecar, and is [] when none exist", () => {
  const { dir: none } = makeTmpRepo();
  assert.deepEqual(runCensus(none).db.dataFiles, []);

  const { dir } = makeTmpRepo({
    mutate: (d) => {
      fs.mkdirSync(path.join(d, "node_modules", "pkg"), { recursive: true });
      fs.writeFileSync(path.join(d, "node_modules", "pkg", "x.db"), "x");
      for (const tool of [".codegraph", ".worktrees"]) {
        fs.mkdirSync(path.join(d, tool), { recursive: true });
        fs.writeFileSync(path.join(d, tool, "index.db"), "x");
      }
      fs.writeFileSync(path.join(d, "local.sqlite3"), "abc");
    },
  });
  assert.deepEqual(runCensus(dir).db.dataFiles, [{ path: "local.sqlite3", bytes: 3, walBytes: 0 }]);
});

test("db.dataFiles leaves out a data file under a fixture folder, and keeps one in a plain data folder", () => {
  const files = { "src/a.ts": "export const a = 1;\n" };
  for (const dir of ["test/fixture", "fixtures", "testdata/app", "test/data", "server/data"]) files[`${dir}/app.sqlite`] = "abc";
  assert.deepEqual(runCensus(writeRepo(files)).db.dataFiles, [{ path: "server/data/app.sqlite", bytes: 3, walBytes: 0 }]);
});

test("db.dataFiles lists the 20 largest files, largest first", () => {
  // The name order is the opposite of the size order.
  const added = Array.from({ length: 23 }, (_, i) => ({ path: `d${String(i).padStart(2, "0")}.db`, bytes: 10 + i, walBytes: 0 }));
  const { dir } = makeTmpRepo({
    mutate: (d) => {
      for (const f of added) fs.writeFileSync(path.join(d, f.path), Buffer.alloc(f.bytes));
    },
  });
  assert.deepEqual(runCensus(dir).db.dataFiles, added.toReversed().slice(0, 20));
});

test("db.dataFiles leaves out a data file that vanishes before its stat, keeps the others, and the db and runtime scopes survive", () => {
  const { dir } = makeTmpRepo({
    mutate: (d) => {
      fs.writeFileSync(path.join(d, "gone.db"), "gone");
      fs.writeFileSync(path.join(d, "kept.db"), "abc");
    },
  });
  const gone = path.join(dir, "gone.db");
  const realStat = fs.statSync;
  const stat = mock.method(fs, "statSync", (p, ...rest) => {
    if (p === gone) throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${p}'`), { code: "ENOENT" });
    return realStat(p, ...rest);
  });
  let census;
  try {
    census = runCensus(dir);
  } finally {
    stat.mock.restore();
  }
  assert.deepEqual(census.db.dataFiles, [{ path: "kept.db", bytes: 3, walBytes: 0 }]);
  assert.equal(census.errors?.db, undefined);
  assert.ok("db" in census.scope, "scope keeps db");
  assert.ok("runtime" in census.scope, "scope keeps runtime");
});

test("db.schemaPaths includes TS/JS schema and migrations modules, not a lookalike name", () => {
  const { dir } = makeTmpRepo({
    mutate: (d) => {
      fs.writeFileSync(path.join(d, "server", "db", "schema.ts"), "export const t = 1\n");
      fs.writeFileSync(path.join(d, "server", "db", "migrations.ts"), "export const m = 1\n");
      fs.writeFileSync(path.join(d, "server", "db", "schemaSync.ts"), "export const s = 1\n");
    },
  });
  const { schemaPaths } = runCensus(dir).db;
  assert.ok(schemaPaths.includes("server/db/schema.ts"));
  assert.ok(schemaPaths.includes("server/db/migrations.ts"));
  assert.ok(!schemaPaths.includes("server/db/schemaSync.ts"));
});

test("db.schemaPaths and db.sqlFiles both include server/db/schema.sql", () => {
  const { dir } = makeTmpRepo();
  const census = runCensus(dir);
  assert.ok(census.db.schemaPaths.includes("server/db/schema.sql"));
  assert.ok(census.db.sqlFiles.includes("server/db/schema.sql"));
});

test("db.queryHits counts server/index.ts and skips the test file", () => {
  const { dir } = makeTmpRepo();
  const census = runCensus(dir);
  const hit = census.db.queryHits.find((h) => h.path === "server/index.ts");
  assert.ok(hit, "expected a queryHits entry for server/index.ts");
  assert.ok(hit.count >= 1);
  assert.ok(
    !census.db.queryHits.some((h) => h.path === "server/index.test.ts"),
    "server/index.test.ts must not appear in queryHits",
  );
});

test("db.queryHits does not fire on a `Select` identifier in an import", () => {
  const { dir } = makeTmpRepo({
    mutate: (d) => {
      fs.writeFileSync(
        path.join(d, "client", "src", "Picker.tsx"),
        "import { MultiSelect } from './MultiSelect';\nexport const Picker = () => <MultiSelect />;\n",
      );
    },
  });
  const census = runCensus(dir);
  assert.ok(
    !census.db.queryHits.some((h) => h.path === "client/src/Picker.tsx"),
    "an import of MultiSelect must not count as a SQL query",
  );
  assert.ok(
    census.db.queryHits.some((h) => h.path === "server/index.ts"),
    "real SQL in server/index.ts must still be counted",
  );
});

for (const [name, source, count] of [
  ["a subquery in the column list is one hit", "select a, (select b from c) from d", 1],
  ["a union is two hits", "select a from b union select c from d", 2],
  ["SELECT, a column and FROM on three lines is one hit", "SELECT\n  id\nFROM users", 1],
  ["a SELECT cut off by the next one is none", "SELECT x SELECT FROM y", 0],
  ["a column list over several lines is one hit", "SELECT id,\n  name\nFROM users\nWHERE x", 1],
  ["an indented FROM on its own line is one hit", "SELECT *\n  FROM users\n  WHERE x", 1],
  ["a multi-line query with CRLF line ends is one hit", "SELECT id,\r\n  name\r\nFROM users", 1],
  ["a multi-line union is two hits", "SELECT a,\n  b\nFROM c\nUNION\nSELECT d,\n  e\nFROM f", 2],
  ["a FROM in a later statement is none", "SELECT 1;\nDELETE\nFROM users", 0],
  ["wrapped prose with from inside a later line is none", "select the row\n * it was read from the list", 0],
]) {
  test(`db.queryHits: ${name}`, () => {
    const { dir } = makeTmpRepo({ mutate: (d) => fs.writeFileSync(path.join(d, "server", "query.ts"), `export const q = \`${source} \`;\n`) });
    const hit = runCensus(dir).db.queryHits.find((h) => h.path === "server/query.ts");
    assert.equal(hit?.count ?? 0, count);
  });
}

for (const [name, source, count] of [
  ["each MongoDB .aggregate( call is a hit", "await users.aggregate([]);\nawait orders.aggregate(pipeline);\n", 2],
  ["each MongoDB .find({ call is a hit", "await users.find({ active: true });\nawait orders.find({});\n", 2],
  ["an array .find( with a callback is none", "const first = users.find((u) => u.active);\n", 0],
]) {
  test(`db.queryHits: ${name}`, () => {
    const { queryHits } = runCensus(writeRepo({ "server/store.ts": source })).db;
    assert.deepEqual(queryHits, count === 0 ? [] : [{ path: "server/store.ts", count }]);
  });
}

test("db.queryHits ignores SQL-shaped prose in a markdown file", () => {
  const { dir } = makeTmpRepo({
    mutate: (repoDir) => {
      fs.writeFileSync(
        path.join(repoDir, "NOTES.md"),
        "Example: `SELECT id FROM users WHERE active = true`\n",
      );
    },
  });
  const census = runCensus(dir);
  assert.ok(
    !census.db.queryHits.some((h) => h.path === "NOTES.md"),
    "NOTES.md must not appear in queryHits — .md is not a CODE_EXTENSIONS extension",
  );
  const hit = census.db.queryHits.find((h) => h.path === "server/index.ts");
  assert.ok(hit, "expected server/index.ts to still be counted after the extension filter");
  assert.ok(hit.count >= 1);
});

test("tests.testFileCount is 1 and sourceFileCount is at least 4", () => {
  const { dir } = makeTmpRepo();
  const census = runCensus(dir);
  assert.equal(census.tests.testFileCount, 1);
  assert.ok(census.tests.sourceFileCount >= 4);
});

test("isTestCodeFile counts this repo's test code, never a fixture dir's files", () => {
  for (const rel of [
    "src/a.test.ts",
    "src/a.spec.js",
    "test/app.e2e.ts",
    "skills/audit/test/helpers.mjs",
    "test/fixtures.ts",
    "src/test/java/com/x/FooTest.java",
    "tests/test_api.py",
  ]) {
    assert.equal(isTestCodeFile(rel), true, rel);
  }
  for (const rel of [
    "skills/audit/test/fixture/server/index.ts",
    "skills/audit/test/fixture/server/index.test.ts",
    "skills/audit/test/fixture-legacy/bold-lines.md",
    "test/__snapshots__/a.test.ts.snap",
    "tests/data/sample.json",
    "test/fixtures/payload.ts",
    "pkg/testdata/x.go",
    "src/app.ts",
  ]) {
    assert.equal(isTestCodeFile(rel), false, rel);
  }
  assert.equal(isSourceFile("skills/audit/test/fixture/server/index.ts"), false);
});

test("tests.testFileCount skips fixture dirs and non-code files under test/; sourceFileCount and zeroTestDirs follow", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-tests-"));
  for (const rel of ["src/a.ts", "src/a.test.ts", "test/helpers.mjs", "test/fixture/b.ts", "test/fixture/b.test.ts", "test/fixture/notes.md"]) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), "export const x = 1;\n");
  }
  const census = runCensus(dir);
  assert.equal(census.tests.testFileCount, 2);
  assert.equal(census.tests.sourceFileCount, 1);
  assert.ok(!census.tests.zeroTestDirs.includes("src"));
});

test("tests.runners includes vitest", () => {
  const { dir } = makeTmpRepo();
  const census = runCensus(dir);
  assert.ok(census.tests.runners.includes("vitest"));
});

/** Writes `content` to `<dir>/<rel>`, creating parent dirs. */
function writeAt(dir, rel, content) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
}

/** The runners the census finds in the fixture repo once its own vitest config is gone and `files` (`{ rel: content }`) are written into it. */
function runnersWith(files) {
  const { dir } = makeTmpRepo({
    mutate: (repoDir) => {
      fs.rmSync(path.join(repoDir, "vitest.config.ts"));
      for (const [rel, content] of Object.entries(files)) writeAt(repoDir, rel, content);
    },
  });
  return runCensus(dir).tests.runners;
}

test("tests.runners is empty without a runner's config or dependency", () => {
  assert.deepEqual(runnersWith({}), []);
});

for (const [rel, runner] of [
  ["vitest.config.ts", "vitest"],
  ["jest.config.js", "jest"],
  ["client/jest.config.ts", "jest"],
  ["playwright.config.ts", "playwright"],
  [".mocharc", "mocha"],
  [".mocharc.json", "mocha"],
]) {
  test(`tests.runners detects ${runner} by ${rel} alone`, () => {
    assert.deepEqual(runnersWith({ [rel]: "\n" }), [runner]);
  });
}

for (const [dep, runner] of [["vitest", "vitest"], ["jest", "jest"], ["playwright", "playwright"], ["@playwright/test", "playwright"], ["mocha", "mocha"]]) {
  test(`tests.runners detects ${runner} by a package.json dependency on ${dep} alone`, () => {
    assert.deepEqual(runnersWith({ "server/package.json": `${JSON.stringify({ devDependencies: { [dep]: "^1.0.0" } })}\n` }), [runner]);
  });
}

test("tests.runners excludes a vitest config that sits only under a nested test/fixture dir", () => {
  const { dir } = makeTmpRepo({
    mutate: (repoDir) => {
      fs.rmSync(path.join(repoDir, "vitest.config.ts"));
      writeAt(repoDir, "skills/x/test/fixture/vitest.config.ts", "export default {};\n");
    },
  });
  const census = runCensus(dir);
  assert.ok(!census.tests.runners.includes("vitest"), `runners: ${JSON.stringify(census.tests.runners)}`);
});

for (const fixtureDir of ["fixtures", "__fixtures__", "testdata", "test/data"]) {
  test(`tests.runners excludes a jest config under ${fixtureDir}/`, () => {
    const { dir } = makeTmpRepo({
      mutate: (repoDir) => writeAt(repoDir, `pkg/${fixtureDir}/jest.config.js`, "module.exports = {};\n"),
    });
    const census = runCensus(dir);
    assert.ok(!census.tests.runners.includes("jest"), `runners: ${JSON.stringify(census.tests.runners)}`);
  });
}

test("tests.runners still detects a config under fixture-tools/ (segment match, not prefix)", () => {
  const { dir } = makeTmpRepo({
    mutate: (repoDir) => {
      fs.rmSync(path.join(repoDir, "vitest.config.ts"));
      writeAt(repoDir, "tools/fixture-tools/vitest.config.ts", "export default {};\n");
    },
  });
  const census = runCensus(dir);
  assert.ok(census.tests.runners.includes("vitest"), `runners: ${JSON.stringify(census.tests.runners)}`);
});

test("tests.runners ignores a fixture package.json naming mocha and a fixture conftest.py", () => {
  const { dir } = makeTmpRepo({
    mutate: (repoDir) => {
      writeAt(repoDir, "app/fixtures/package.json", '{"devDependencies":{"mocha":"^10.0.0"}}\n');
      writeAt(repoDir, "app/fixtures/conftest.py", "import pytest\n");
    },
  });
  const { runners } = runCensus(dir).tests;
  assert.ok(!runners.includes("mocha"), `runners: ${JSON.stringify(runners)}`);
  assert.ok(!runners.includes("pytest"), `runners: ${JSON.stringify(runners)}`);
});

for (const [script, expected] of [
  ["node --test 'test/*.test.mjs'", true],
  ["node --experimental-vm-modules --test x", true],
  ["jest --testPathPattern foo", false],
  ["node --test-reporter=spec x.js", false],
  ["node --import tsx --test x", true],
  ["node --loader ts-node/esm --test", true],
  ["node -r dotenv/config --test", true],
  ["node --env-file=.env --test", true],
  ["node --inspect script.js --test", false],
]) {
  test(`tests.runners ${expected ? "includes" : "excludes"} node:test for script ${JSON.stringify(script)}`, () => {
    const { dir } = makeTmpRepo({
      mutate: (repoDir) =>
        fs.writeFileSync(
          path.join(repoDir, "package.json"),
          JSON.stringify({ name: "fixture", private: true, scripts: { test: script } }),
        ),
    });
    const { runners } = runCensus(dir).tests;
    assert.equal(runners.includes("node:test"), expected, `runners: ${JSON.stringify(runners)}`);
  });
}

test("tests.runners excludes node:test when only a fixture package.json runs node --test", () => {
  const { dir } = makeTmpRepo({
    mutate: (repoDir) => writeAt(repoDir, "lib/test/fixture/package.json", '{"scripts":{"test":"node --test"}}\n'),
  });
  assert.ok(!runCensus(dir).tests.runners.includes("node:test"));
});

test("isFixturePath matches fixture dirs by path segment only", () => {
  assert.equal(isFixturePath("a/test/fixture/b.ts"), true);
  assert.equal(isFixturePath("a/fixtures/b"), true);
  assert.equal(isFixturePath("a/__fixtures__/b"), true);
  assert.equal(isFixturePath("a/testdata/b"), true);
  assert.equal(isFixturePath("a/test/data/b"), true);
  assert.equal(isFixturePath("a/tests/data/b"), true);
  assert.equal(isFixturePath("a/data/b"), false);
  assert.equal(isFixturePath("a/fixture-tools/b"), false);
  assert.equal(isFixturePath("src/fixtureLoader.ts"), false);
  assert.equal(isFixturePath("fixtures"), false, "a bare basename is a file, not a fixture dir");
});

test("tests.zeroTestDirs includes client and shared, excludes server", () => {
  const { dir } = makeTmpRepo();
  const census = runCensus(dir);
  const { zeroTestDirs } = census.tests;
  assert.ok(zeroTestDirs.includes("client"));
  assert.ok(zeroTestDirs.includes("shared"));
  assert.ok(!zeroTestDirs.includes("server"));
});

function writeFlatRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-mirror-"));
  for (const rel of files) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), "export const x = 1;\n");
  }
  return dir;
}

test("tests.testDirs lists every test, tests and __tests__ dir once, sorted, at any depth", () => {
  const dir = writeFlatRepo([
    "test/a.test.ts", "test/b.test.ts", "pkg/tests/unit/c.test.ts", "client/src/__tests__/d.tsx", "client/src/__tests__/test/e.ts", "latest/f.ts", "src/test.ts",
  ]);
  assert.deepEqual(runCensus(dir).tests.testDirs, ["client/src/__tests__", "client/src/__tests__/test", "pkg/tests", "test"]);
});

test("tests.testDirs is empty when tests sit beside their source", () => {
  assert.deepEqual(runCensus(writeFlatRepo(["src/a.ts", "src/a.test.ts"])).tests.testDirs, []);
});

test("tests.zeroTestDirs credits a dir whose tests live in a root test|tests/<dir>/ mirror", () => {
  const dir = writeFlatRepo(["client/src/app.ts", "server/main.ts", "shared/types.ts", "test/client/app.test.ts", "tests/server/main.spec.ts"]);
  assert.deepEqual(runCensus(dir).tests.zeroTestDirs, ["shared"]);
});

test("tests.zeroTestDirs: code tested from a differently named test/<dir>/ is not zero-test", () => {
  const dir = writeFlatRepo(["server/main.ts", "shared/types.ts", "test/server/main.test.ts", "test/server/types.test.ts"]);
  fs.writeFileSync(path.join(dir, "test/server/types.test.ts"), 'import { x } from "../../shared/types";\nexport const y = x;\n');
  assert.deepEqual(runCensus(dir).tests.zeroTestDirs, []);
});

test("tests.zeroTestDirs: a test whose path tail mirrors a source file credits that file's dir", () => {
  const dir = writeFlatRepo(["docs/design/render.mjs", "test/design/render.test.ts"]);
  assert.deepEqual(runCensus(dir).tests.zeroTestDirs, []);
});

test("tests.zeroTestDirs: a bare basename-stem match with no path tail or import credits nothing", () => {
  const dir = writeFlatRepo(["lib/paths.ts", "server/main.ts", "test/server/paths.test.ts"]);
  assert.deepEqual(runCensus(dir).tests.zeroTestDirs, ["lib"]);
});

test("tests.zeroTestDirs: an import from a non-test helper under the test dir credits nothing", () => {
  const dir = writeFlatRepo(["shared/types.ts", "test/helpers.ts"]);
  fs.writeFileSync(path.join(dir, "test/helpers.ts"), 'import { x } from "../shared/types";\nexport const y = x;\n');
  assert.deepEqual(runCensus(dir).tests.zeroTestDirs, ["shared"]);
});

test("tests.zeroTestDirs: a test import that resolves to a non-source file credits nothing", () => {
  const dir = writeFlatRepo(["shared/types.ts", "shared/data.json", "test/server/a.test.ts"]);
  fs.writeFileSync(path.join(dir, "test/server/a.test.ts"), 'import data from "../../shared/data.json";\nexport const y = data;\n');
  assert.deepEqual(runCensus(dir).tests.zeroTestDirs, ["shared"]);
});

test("tests.zeroTestDirs: a file directly in the root test dir credits nothing", () => {
  const dir = writeFlatRepo(["bin/run.js", "test/run.test.js"]);
  assert.deepEqual(runCensus(dir).tests.zeroTestDirs, ["bin"]);
});

test("tests.zeroTestDirs: a fixture under the root test mirror credits nothing", () => {
  const dir = writeFlatRepo(["client/a.ts", "test/fixture/client/a.test.ts"]);
  assert.deepEqual(runCensus(dir).tests.zeroTestDirs, ["client"]);
});

test("scope.tests leaves out source of a dir covered by a root test mirror", () => {
  const dir = writeFlatRepo(["client/src/app.ts", "shared/types.ts", "test/client/shell.test.ts"]);
  const { files } = runCensus(dir).scope.tests;
  assert.ok(!files.includes("client/src/app.ts"), files.join(","));
  assert.ok(files.includes("shared/types.ts"), files.join(","));
});

test("docs README entry has links === 2 and deadLinks == [docs/missing.md]", () => {
  const { dir } = makeTmpRepo();
  const census = runCensus(dir);
  const readme = census.docs.docs.find((d) => d.path === "README.md");
  assert.ok(readme, "expected a README.md doc entry");
  assert.equal(readme.links, 2);
  assert.deepEqual(readme.deadLinks, ["docs/missing.md"]);
});

test("docs: root-relative, encoded and <…> links resolve; mailto/ftp/https/anchor links are not checked", () => {
  const { dir } = makeTmpRepo({
    mutate: (repoDir) => {
      fs.mkdirSync(path.join(repoDir, "docs"), { recursive: true });
      fs.writeFileSync(path.join(repoDir, "docs", "run-json.md"), "# run\n");
      fs.writeFileSync(path.join(repoDir, "docs", "a b.md"), "# ab\n");
      fs.writeFileSync(
        path.join(repoDir, "README.md"),
        "[root](/docs/run-json.md) [mail](mailto:a@b.c) [ftp](ftp://h/x) [enc](docs/a%20b.md) [angle](<docs/a b.md>) [anchor](#top)\n" +
          "[gone](/docs/missing.md) [web](https://x.y)\n",
      );
    },
  });
  const readme = runCensus(dir).docs.docs.find((d) => d.path === "README.md");
  assert.equal(readme.links, 4);
  assert.deepEqual(readme.deadLinks, ["docs/missing.md"]);
});

test("docs: a link by reference counts once, and is dead when its file is missing", () => {
  const files = { "README.md": "[t][r], [r]\n\n[r]: docs/x.md\n[unused]: docs/y.md\n" };
  const readmeOf = (dir) => runCensus(dir).docs.docs.find((d) => d.path === "README.md");
  const missing = readmeOf(writeRepo(files));
  assert.deepEqual([missing.links, missing.deadLinks], [1, ["docs/x.md"]]);
  const present = readmeOf(writeRepo({ ...files, "docs/x.md": "# x\n" }));
  assert.deepEqual([present.links, present.deadLinks], [1, []]);
});

test("docs: a nested doc's root-relative and ../ links resolve", () => {
  const { dir } = makeTmpRepo({
    mutate: (repoDir) => {
      fs.mkdirSync(path.join(repoDir, "docs", "sub"), { recursive: true });
      fs.writeFileSync(path.join(repoDir, "docs", "run-json.md"), "# run\n");
      fs.writeFileSync(path.join(repoDir, "docs", "sub", "g.md"), "[r](/README.md) [up](../run-json.md)\n");
    },
  });
  const g = runCensus(dir).docs.docs.find((d) => d.path === "docs/sub/g.md");
  assert.ok(g, "expected a docs/sub/g.md doc entry");
  assert.equal(g.links, 2);
  assert.deepEqual(g.deadLinks, []);
});

test("docs staleAgainst flags a linked file newer than the doc", () => {
  const { dir } = makeTmpRepo({
    mutate: (repoDir) => {
      const oldDate = new Date("2020-01-01T00:00:00Z");
      const now = new Date();
      fs.utimesSync(path.join(repoDir, "README.md"), oldDate, oldDate);
      fs.utimesSync(path.join(repoDir, "shared", "types.ts"), now, now);
    },
  });
  const census = runCensus(dir);
  const readme = census.docs.docs.find((d) => d.path === "README.md");
  assert.ok(readme.staleAgainst.includes("shared/types.ts"));
});

test("docs staleAgainst does not flag a linked file older than the doc", () => {
  const { dir } = makeTmpRepo({
    mutate: (repoDir) => {
      const oldDate = new Date("2020-01-01T00:00:00Z");
      const now = new Date();
      fs.utimesSync(path.join(repoDir, "README.md"), now, now);
      fs.utimesSync(path.join(repoDir, "shared", "types.ts"), oldDate, oldDate);
    },
  });
  const census = runCensus(dir);
  const readme = census.docs.docs.find((d) => d.path === "README.md");
  assert.deepEqual(readme.staleAgainst, []);
});

test("security.envFiles, lockfile, and manifestAgeDays", () => {
  const { dir } = makeTmpRepo();
  const census = runCensus(dir);
  assert.deepEqual(census.security.envFiles, [".env"]);
  assert.equal(census.security.lockfile, false);
  assert.equal(typeof census.security.manifestAgeDays, "number");
  assert.ok(census.security.manifestAgeDays >= 0);
});

for (const name of [
  "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb", "Cargo.lock", "poetry.lock", "uv.lock", "pdm.lock",
  "Pipfile.lock", "go.sum", "composer.lock", "Gemfile.lock",
]) {
  test(`security.lockfile is ${name} with it at the root, false with it only in a subdirectory`, () => {
    const lockfileAt = (rel) => runCensus(makeTmpRepo({ mutate: (d) => writeAt(d, rel, "\n") }).dir).security.lockfile;
    assert.equal(lockfileAt(name), name);
    assert.equal(lockfileAt(`server/${name}`), false);
  });
}

const PACKAGE_IN_MONOREPO = { "pnpm-lock.yaml": "\n", "packages/a/package.json": "{}\n" };
const lockfileOfPackageA = (files, opts) => runCensus(path.join(writeRepo(files, opts), "packages", "a")).security.lockfile;

test("security.lockfile of a package is the path up to the lockfile at the git root", () => {
  assert.equal(lockfileOfPackageA(PACKAGE_IN_MONOREPO), "../../pnpm-lock.yaml");
});

test("security.lockfile is the nearest one: the package's own before the git root's", () => {
  assert.equal(lockfileOfPackageA({ ...PACKAGE_IN_MONOREPO, "packages/a/uv.lock": "\n" }), "uv.lock");
});

test("security.lockfile without git looks in the audited folder only", () => {
  assert.equal(lockfileOfPackageA(PACKAGE_IN_MONOREPO, { git: false }), false);
});

test("a bun.lock is not counted as a source file", () => {
  const dir = writeRepo({ "package.json": "{}\n", "bun.lock": "\n", "a.ts": "export const a = 1;\n" });
  assert.equal(runCensus(dir).inventory.fileCount, 2);
});

test("security.manifestAgeDays in git is the age of the manifest's last commit, not of its checkout", () => {
  const { dir } = makeTmpRepo({ git: true });
  const manifest = path.join(dir, "package.json");
  fs.appendFileSync(manifest, "\n");
  const date = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000).toISOString();
  execFileSync("git", ["-C", dir, ...GIT_ID, "commit", "-q", "-m", "old manifest", "--", "package.json"], {
    stdio: "ignore",
    env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });

  const age = runCensus(dir).security.manifestAgeDays;
  assert.ok(age === 400 || age === 401, `manifestAgeDays: ${age}`);
});

/** Sets the mtime of `dir`'s package.json `days` days back. */
function ageManifest(dir, days) {
  const then = new Date(Date.now() - days * 24 * 60 * 60 * 1000 - 60_000);
  fs.utimesSync(path.join(dir, "package.json"), then, then);
}

test("security.manifestAgeDays falls back to the mtime without git, and for an untracked manifest", () => {
  const { dir } = makeTmpRepo();
  ageManifest(dir, 10);
  assert.equal(runCensus(dir).security.manifestAgeDays, 10);

  const untracked = writeRepo({ "a.ts": "export const a = 1;\n" });
  fs.writeFileSync(path.join(untracked, "package.json"), "{}\n");
  ageManifest(untracked, 10);
  assert.equal(runCensus(untracked).security.manifestAgeDays, 10);
});

test("security.grepHits finds eval( and dangerouslySetInnerHTML, pickle.loads is empty", () => {
  const { dir } = makeTmpRepo();
  const census = runCensus(dir);
  const { grepHits } = census.security;

  const evalHit = grepHits["eval("].find((h) => h.path === "server/index.ts");
  assert.ok(evalHit, "expected an eval( hit for server/index.ts");
  assert.equal(evalHit.count, 1);

  const dangHit = grepHits["dangerouslySetInnerHTML"].find(
    (h) => h.path === "client/src/App.tsx",
  );
  assert.ok(dangHit, "expected a dangerouslySetInnerHTML hit for client/src/App.tsx");
  assert.equal(dangHit.count, 1);

  assert.deepEqual(grepHits["pickle.loads"], []);
});

test("meta.churnTop[0] is server/index.ts with commits === 2 after a second commit", () => {
  const { dir } = makeTmpRepo({ git: true }); // helper's own commit is #1

  fs.appendFileSync(path.join(dir, "server", "index.ts"), "\n// churn\n");
  execFileSync("git", ["-C", dir, "add", "-A"], { stdio: "ignore" });
  execFileSync(
    "git",
    ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "x"],
    { stdio: "ignore" },
  ); // commit #2

  const census = runCensus(dir);
  assert.equal(census.git, true);
  assert.equal(census.meta.churnTop[0].path, "server/index.ts");
  assert.equal(census.meta.churnTop[0].commits, 2);
});

function commitAllIn(dir, msg) {
  execFileSync("git", ["-C", dir, "add", "-A"], { stdio: "ignore" });
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", msg], { stdio: "ignore" });
}

test("meta.churnTop leaves out a deleted file however many commits it had", () => {
  const { dir } = makeTmpRepo({ git: true });
  for (let i = 0; i < 3; i++) {
    fs.writeFileSync(path.join(dir, "gone.ts"), `export const g = ${i};\n`);
    commitAllIn(dir, `gone ${i}`);
  }
  execFileSync("git", ["-C", dir, "rm", "-q", "gone.ts"], { stdio: "ignore" });
  commitAllIn(dir, "rm gone");

  const paths = runCensus(dir).meta.churnTop.map((c) => c.path);
  assert.ok(!paths.includes("gone.ts"), `deleted path listed: ${JSON.stringify(paths)}`);
  assert.ok(paths.includes("server/index.ts"), `live path missing: ${JSON.stringify(paths)}`);
});

test("meta.churnTop counts a moved file at its new path only, with the commits made there", () => {
  const { dir } = makeTmpRepo({ git: true });
  fs.mkdirSync(path.join(dir, "old"));
  for (let i = 0; i < 3; i++) {
    fs.writeFileSync(path.join(dir, "old", "a.ts"), `export const a = ${i};\n`);
    commitAllIn(dir, `a ${i}`);
  }
  fs.mkdirSync(path.join(dir, "new"));
  execFileSync("git", ["-C", dir, "mv", "old/a.ts", "new/a.ts"], { stdio: "ignore" });
  commitAllIn(dir, "move a");

  const churn = runCensus(dir).meta.churnTop;
  assert.equal(churn.find((c) => c.path === "old/a.ts"), undefined);
  assert.deepEqual(churn.find((c) => c.path === "new/a.ts"), { path: "new/a.ts", commits: 1 });
});

test("meta.churnTop filters deleted paths before taking the top 20", () => {
  const { dir } = makeTmpRepo({
    git: true,
    mutate: (repoDir) => {
      fs.mkdirSync(path.join(repoDir, "live"));
      for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(repoDir, "live", `f${i}.ts`), `export const f${i} = 1;\n`);
    },
  });
  fs.mkdirSync(path.join(dir, "dead"));
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < 21; i++) fs.writeFileSync(path.join(dir, "dead", `d${i}.ts`), `export const d = ${round};\n`);
    commitAllIn(dir, `dead ${round}`);
  }
  fs.rmSync(path.join(dir, "dead"), { recursive: true });
  commitAllIn(dir, "rm dead");

  const churn = runCensus(dir).meta.churnTop;
  assert.equal(churn.length, 20);
  for (const { path: rel } of churn) {
    assert.ok(!rel.startsWith("dead/"), `deleted path listed: ${rel}`);
    assert.ok(fs.existsSync(path.join(dir, rel)), `listed path does not exist: ${rel}`);
  }
});

test("meta.churnTop is empty and git is false for a non-git repo", () => {
  const { dir } = makeTmpRepo();
  const census = runCensus(dir);
  assert.equal(census.git, false);
  assert.deepEqual(census.meta.churnTop, []);
});

test("meta.entryPoints includes server/index.ts", () => {
  const { dir } = makeTmpRepo();
  const census = runCensus(dir);
  assert.ok(census.meta.entryPoints.includes("server/index.ts"));
});

test("meta.priorAudits lists a created audits/*.md report", () => {
  const { dir } = makeTmpRepo({
    mutate: (repoDir) => {
      fs.mkdirSync(path.join(repoDir, "audits"), { recursive: true });
      fs.writeFileSync(path.join(repoDir, "audits", "2026-01-01-audit.md"), "# Audit\n");
    },
  });
  const census = runCensus(dir);
  assert.ok(census.meta.priorAudits.includes("audits/2026-01-01-audit.md"));
});

test("meta.workspaces detects the pnpm workspace and its packages", () => {
  const { dir } = makeTmpRepo();
  const census = runCensus(dir);
  assert.deepEqual(census.meta.workspaces, { type: "pnpm", packages: ["client", "server"] });
});

/** The fixture repo with its pnpm marker removed and `files` (path → text) written in its place. */
function workspaceRepo(files) {
  return makeTmpRepo({
    mutate: (repoDir) => {
      fs.rmSync(path.join(repoDir, "pnpm-workspace.yaml"));
      for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(repoDir, rel), text);
    },
  }).dir;
}

test("meta.workspaces: lerna.json gives a lerna workspace with no package list", () => {
  assert.deepEqual(runCensus(workspaceRepo({ "lerna.json": "{}" })).meta.workspaces, { type: "lerna", packages: [] });
});

test("meta.workspaces: a Cargo.toml with [workspace] gives a cargo workspace; one without gives none", () => {
  assert.deepEqual(runCensus(workspaceRepo({ "Cargo.toml": '[workspace]\nmembers = ["a"]\n' })).meta.workspaces, { type: "cargo", packages: [] });
  assert.deepEqual(runCensus(workspaceRepo({ "Cargo.toml": '[package]\nname = "x"\n' })).meta.workspaces, { type: null, packages: [] });
});

test("meta.workspaces: go.work gives a go workspace; no marker gives none", () => {
  assert.deepEqual(runCensus(workspaceRepo({ "go.work": "go 1.21\n" })).meta.workspaces, { type: "go", packages: [] });
  assert.deepEqual(runCensus(workspaceRepo({})).meta.workspaces, { type: null, packages: [] });
});

test("meta.workspaces: markers are checked in the order pnpm, lerna, package.json, cargo, go", () => {
  const all = {
    "pnpm-workspace.yaml": "packages:\n  - client\n",
    "lerna.json": "{}",
    "package.json": '{ "workspaces": ["packages/*"] }',
    "Cargo.toml": "[workspace]\n",
    "go.work": "go 1.21\n",
  };
  for (const [marker, type] of [
    ["pnpm-workspace.yaml", "pnpm"], ["lerna.json", "lerna"], ["package.json", "npm"], ["Cargo.toml", "cargo"], ["go.work", "go"],
  ]) {
    assert.equal(runCensus(workspaceRepo(all)).meta.workspaces.type, type);
    delete all[marker];
  }
});

const SETTINGS_ONLY_PNPM = "allowBuilds:\n  esbuild: true\n";

test("meta.workspaces: a pnpm-workspace.yaml that names no package is not a workspace marker", () => {
  for (const text of [
    SETTINGS_ONLY_PNPM,
    "packages:\n",
    "packages:\n  - # nothing\n  -\n",
    "packages: []\n",
    "packages: [ ] # none\n",
    "packages: null\n",
    "packages: ~\n",
    "packages: # none yet\nallowBuilds:\n  esbuild: true\n",
    "# packages: none\nallowBuilds: # not packages: here\n  esbuild: true\n",
    '{ "allowBuilds": { "esbuild": true } }\n',
  ]) {
    assert.deepEqual(runCensus(workspaceRepo({ "pnpm-workspace.yaml": text })).meta.workspaces, { type: null, packages: [] }, text);
  }
});

test("meta.workspaces: a pnpm list in a form the census does not read is still a pnpm workspace, with its packages unread", () => {
  for (const text of [
    'packages: ["apps/*", "packages/*"]\n',
    "packages: [\n  apps/*,\n]\n",
    "packages:\n  [apps/*]\n",
    "packages:\n  *shared\n",
    "packages: *shared\n",
    '# JSON\n{ "packages": ["apps/*"] }\n',
    '---\n{ "packages": ["apps/*"] }\n',
    ' {packages: [apps/*]}\n',
    "  packages:\n    - apps/*\n",
  ]) {
    assert.deepEqual(runCensus(workspaceRepo({ "pnpm-workspace.yaml": text })).meta.workspaces, { type: "pnpm", packages: [] }, text);
  }
});

test("meta.workspaces: a settings-only pnpm-workspace.yaml does not hide lerna.json, nor a package.json list", () => {
  const dir = workspaceRepo({ "pnpm-workspace.yaml": SETTINGS_ONLY_PNPM, "lerna.json": "{}" });
  assert.equal(runCensus(dir).meta.workspaces.type, "lerna");
  const npm = workspaceRepo({ "pnpm-workspace.yaml": SETTINGS_ONLY_PNPM, "package.json": '{ "workspaces": ["packages/*"] }' });
  assert.deepEqual(runCensus(npm).meta.workspaces, { type: "npm", packages: ["packages/*"] });
});

for (const [name, text, packages] of [
  ["a whole-line comment does not end the list", "packages:\n  - apps/*\n  # shared libs\n  - packages/*\n", ["apps/*", "packages/*"]],
  ["a comment after a quoted value is dropped", "packages:\n  - \"apps/*\" # web\n  - 'libs/*'\n", ["apps/*", "libs/*"]],
  ["a comment after an unquoted value is dropped", "packages:\n  - apps/* # web\n", ["apps/*"]],
  ["a # with no whitespace before it is part of the value", "packages:\n  - a#b\n", ["a#b"]],
  ["a # inside quotes is part of the value", "packages:\n  - \"a #b\"\n", ["a #b"]],
  ["an item holding only a comment, or nothing, is dropped", "packages:\n  - # nothing\n  -\n  - apps/*\n", ["apps/*"]],
  ["the key may be quoted", "\"packages\":\n  - apps/*\n", ["apps/*"]],
  ["the key may have a space before its colon", "packages :\n  - apps/*\n", ["apps/*"]],
  ["the file may start with a byte order mark", "\uFEFFpackages:\n  - apps/*\n", ["apps/*"]],
  ["the list may have an anchor", "packages: &p # all\n  - apps/*\n", ["apps/*"]],
  ["the next top-level key ends the list", "packages:\n  - apps/*\nallowBuilds:\n  esbuild: true\n", ["apps/*"]],
]) {
  test(`meta.workspaces, pnpm packages list: ${name}`, () => {
    assert.deepEqual(runCensus(workspaceRepo({ "pnpm-workspace.yaml": text })).meta.workspaces, { type: "pnpm", packages });
  });
}

test("meta.workspaces: a package.json may start with a byte order mark", () => {
  const dir = workspaceRepo({ "package.json": '\uFEFF{ "workspaces": ["packages/*"] }' });
  assert.deepEqual(runCensus(dir).meta.workspaces, { type: "npm", packages: ["packages/*"] });
});

test("fail-open: a section that throws lands in census.errors[name] while the other sections still build", () => {
  const { dir } = makeTmpRepo({
    git: true,
    mutate: (repoDir) => {
      fs.mkdirSync(path.join(repoDir, ".tests-sync"));
      fs.writeFileSync(path.join(repoDir, ".tests-sync", "plan.json"), "{}");
    },
  });
  const boom = {
    get snapshot() {
      throw new Error("checker exploded");
    },
  };
  const census = runCensus(dir, { testsSync: boom });
  assert.deepEqual(census.errors, { tests: "checker exploded" });
  assert.equal("tests" in census, false);
  for (const name of ["inventory", "boundary", "db", "docs", "security", "meta", "deadCode", "loc", "scope"]) assert.ok(census[name], `${name} still built`);
});

test("fail-open: a file listing that fails lands in errors.walk, skips loc and scope, and the sections still run", () => {
  const { dir } = makeTmpRepo({ git: true });
  // A corrupt index: rev-parse still sees a work tree, but ls-files refuses to read it.
  fs.writeFileSync(path.join(dir, ".git", "index"), "not an index");
  const census = runCensus(dir);
  assert.equal(census.git, true);
  assert.equal(typeof census.errors.walk, "string");
  assert.ok(census.errors.walk.length > 0);
  assert.equal("loc" in census, false);
  assert.equal("scope" in census, false);
  assert.deepEqual(census.inventory.locByLang, {});
  assert.ok(census.meta, "sections still ran on the empty file list");
});

test("meta.churnTop paths are raw POSIX: unquoted non-ASCII, untrimmed padding", () => {
  const { dir } = makeTmpRepo({
    git: true,
    mutate: (repoDir) => {
      // Non-ASCII proves the -z: git's default quoting would emit this as a literal `"caf\303\251.md"` string.
      fs.writeFileSync(path.join(repoDir, "café.md"), "hola\n");
      // A quote is still quoted under core.quotePath=false, so this name proves that only -z will do.
      fs.writeFileSync(path.join(repoDir, 'quo"te.md'), "hey\n");
      // A legal leading space proves the length-not-trim fix: .trim()
      // would silently turn this into "padded.md".
      fs.writeFileSync(path.join(repoDir, " padded.md"), "hi\n");
    },
  });

  const census = runCensus(dir);
  const paths = census.meta.churnTop.map((c) => c.path);
  assert.ok(
    paths.includes("café.md"),
    `expected an unquoted "café.md" entry, got: ${JSON.stringify(paths)}`,
  );
  assert.ok(
    paths.includes(" padded.md"),
    `expected an untrimmed " padded.md" entry, got: ${JSON.stringify(paths)}`,
  );
  assert.ok(paths.includes('quo"te.md'), `expected an unescaped 'quo"te.md' entry, got: ${JSON.stringify(paths)}`);
});

test("meta.churnTop is relative to and scoped to the audited subdirectory", () => {
  const outerDir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-outer-"));
  fs.mkdirSync(path.join(outerDir, "sub"), { recursive: true });
  fs.mkdirSync(path.join(outerDir, "other"), { recursive: true });
  fs.writeFileSync(path.join(outerDir, "sub", "a.ts"), "1\n");
  fs.writeFileSync(path.join(outerDir, "other", "b.ts"), "2\n");

  execFileSync("git", ["init"], { cwd: outerDir, stdio: "ignore" });
  execFileSync("git", ["add", "-A"], { cwd: outerDir, stdio: "ignore" });
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "c1"],
    { cwd: outerDir, stdio: "ignore" },
  );

  const census = runCensus(path.join(outerDir, "sub"));
  assert.equal(census.git, true);
  // Repo-root-relative paths (no --relative) would read "sub/a.ts"; an
  // unscoped log walk (no -C-equivalent restriction) would also pull in
  // "other/b.ts", which sits entirely outside the audited subtree.
  assert.deepEqual(census.meta.churnTop, [{ path: "a.ts", commits: 1 }]);
});

test("meta.churnTop counts the last 500 commits that touch the audited subdirectory, not the last 500 of the whole repo", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-busy-"));
  writeAt(dir, "packages/a/x.ts", "1\n");
  writeAt(dir, "packages/b/y.ts", "0\n");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  commitAllIn(dir, "one");
  writeAt(dir, "packages/a/x.ts", "2\n");
  commitAllIn(dir, "two");
  // 500 later commits on the sibling package, through fast-import: 500 `git commit` runs would take far longer.
  const stream = Array.from({ length: 500 }, (_, i) => {
    const from = i === 0 ? "from refs/heads/main^0\n" : "";
    const body = `${i}\n`;
    return `commit refs/heads/main\ncommitter t <t@t> ${1800000000 + i} +0000\ndata 1\nb\n${from}M 100644 inline packages/b/y.ts\ndata ${body.length}\n${body}`;
  }).join("");
  execFileSync("git", ["fast-import", "--quiet", "--force"], { cwd: dir, input: stream });
  execFileSync("git", ["reset", "-q", "--hard"], { cwd: dir });
  assert.deepEqual(runCensus(path.join(dir, "packages", "a")).meta.churnTop, [{ path: "x.ts", commits: 2 }]);
});

test("meta.entryPoints drops a manifest main value that traverses outside the repo", () => {
  const { dir } = makeTmpRepo();

  // A real file one level above the audited repo — proves the value is
  // dropped for lying outside the file list, not because the traversal
  // target doesn't exist.
  const sentinelName = `audit-outside-secret-${path.basename(dir)}.txt`;
  const sentinelPath = path.join(path.dirname(dir), sentinelName);
  fs.writeFileSync(sentinelPath, "must never be reachable from inside the repo\n");

  try {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "fixture", private: true, main: `../${sentinelName}` }),
    );

    const census = runCensus(dir);
    // Exact array, not just "no .. prefix": pins down that the only
    // survivor is the legitimate server/index.ts entry point (from both
    // server/package.json's main and the file-name scan), not just that
    // this one traversing string in particular got filtered.
    assert.deepEqual(census.meta.entryPoints, ["server/index.ts"]);
  } finally {
    fs.rmSync(sentinelPath, { force: true });
  }
});

// --- deadCode -------------------------------------------------------------

const DEAD_CODE_LIST_KEYS = [
  "unusedFiles", "unusedFileCount", "unusedExports", "unusedExportCount", "unusedDeps",
  "unlistedDeps", "unlistedDepCount", "dupes", "dupeCount", "dupePercent",
];

test("deadCode is not applicable without a root package.json", () => {
  const { dir } = makeTmpRepo({ mutate: (repoDir) => fs.rmSync(path.join(repoDir, "package.json")) });
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "audit-fake-"));
  const marker = path.join(scratch, "invoked");
  const fake = path.join(scratch, "knip");
  fs.writeFileSync(fake, `#!/bin/sh\necho x >> "${marker}"\n`, { mode: 0o755 });

  const census = withEnv({ AUDIT_KNIP_BIN: fake, AUDIT_JSCPD_BIN: fake }, () => runCensus(dir));
  assert.deepEqual(census.deadCode, { applicable: false, reason: "no package.json at repo root" });
  assert.equal(fs.existsSync(marker), false, "no tool may run when the section is not applicable");
});

test("deadCode with both tools forced not-installed", () => {
  const { dir } = makeTmpRepo();
  const census = runCensus(dir);
  assert.equal(census.deadCode.applicable, true);
  assert.deepEqual(census.deadCode.tools, { knip: { status: "not-installed" }, jscpd: { status: "not-installed" } });
  for (const key of DEAD_CODE_LIST_KEYS) assert.ok(!(key in census.deadCode), `${key} must be absent`);
  assert.equal(census.errors, undefined);
});

test("census top level is the seven existing sections plus deadCode", () => {
  const { dir } = makeTmpRepo();
  const census = runCensus(dir);
  assert.deepEqual(Object.keys(census), [
    "repo", "generatedAt", "git", "inventory", "boundary", "db", "tests", "docs", "security", "meta", "deadCode", "loc", "scope",
  ]);
});

const KNIP_LIST_KEYS = ["unusedFiles", "unusedFileCount", "unusedExports", "unusedExportCount", "unusedDeps", "unlistedDeps", "unlistedDepCount"];

/** Runs the census on a fresh fixture copy with knip pointed at the fake; `fakeEnv` keys get the FAKE_KNIP_ prefix. */
function censusWithFakeKnip(fakeEnv, { extraEnv = {} } = {}) {
  const { dir } = makeTmpRepo();
  const bin = fakeBin(fs.mkdtempSync(path.join(os.tmpdir(), "audit-bin-")), "knip");
  const vars = { AUDIT_KNIP_BIN: bin, ...extraEnv };
  for (const [name, value] of Object.entries(fakeEnv)) vars[`FAKE_KNIP_${name}`] = value;
  return withEnv(vars, () => runCensus(dir, { trusted: true })).deadCode;
}

/** Writes `json` to a fresh tmp file (never inside the repo) and returns its path. */
function tmpJson(json) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "audit-sample-")), "out.json");
  fs.writeFileSync(file, typeof json === "string" ? json : JSON.stringify(json));
  return file;
}

const KNIP_SAMPLE = path.join(TOOL_SAMPLES, "knip-sample.json");
const KNIP_SAMPLE_LISTS = {
  unusedFiles: ["src/orphan.ts"],
  unusedFileCount: 1,
  unusedExports: [
    { path: "src/used.ts", name: "unusedFn", line: 5 },
    { path: "src/used.ts", name: "UnusedT", line: 9 },
  ],
  unusedExportCount: 2,
  unusedDeps: [
    { name: "is-odd", manifest: "package.json", dev: true },
    { name: "left-pad", manifest: "package.json", dev: false },
  ],
  unlistedDeps: [{ name: "lodash", path: "src/index.ts" }],
  unlistedDepCount: 1,
};

function knipLists(deadCode) {
  return Object.fromEntries(KNIP_LIST_KEYS.filter((key) => key in deadCode).map((key) => [key, deadCode[key]]));
}

test("knip recorded sample parses into the fixed fields", () => {
  const deadCode = censusWithFakeKnip({ STDOUT_FILE: KNIP_SAMPLE, VERSION: "5.88.1" });
  const { status, source, version, secs } = deadCode.tools.knip;
  assert.deepEqual({ status, source, version }, { status: "ran", source: "env", version: "5.88.1" });
  assert.equal(typeof secs, "number");
  assert.deepEqual(knipLists(deadCode), KNIP_SAMPLE_LISTS);
  assert.deepEqual(deadCode.tools.jscpd, { status: "not-installed" });
});

test("knip unusedFiles is capped at 50 with the true count", () => {
  const files = Array.from({ length: 60 }, (_, i) => `src/f${String(59 - i).padStart(2, "0")}.ts`);
  const deadCode = censusWithFakeKnip({ STDOUT_FILE: tmpJson({ files, issues: [] }) });
  assert.equal(deadCode.unusedFiles.length, 50);
  assert.equal(deadCode.unusedFiles[0], "src/f00.ts");
  assert.equal(deadCode.unusedFiles[49], "src/f49.ts");
  assert.equal(deadCode.unusedFileCount, 60);
});

function knipIssue(file, lists = {}) {
  return { file, dependencies: [], devDependencies: [], unlisted: [], exports: [], types: [], ...lists };
}

test("knip lists are ordered and capped", () => {
  const zExports = Array.from({ length: 55 }, (_, i) => ({ name: `e${String(i).padStart(2, "0")}`, line: 55 - i }));
  const zUnlisted = Array.from({ length: 25 }, (_, i) => ({ name: `u${String(24 - i).padStart(2, "0")}` }));
  const sample = {
    files: [],
    issues: [
      knipIssue("src/z.ts", { exports: zExports, unlisted: zUnlisted }),
      knipIssue("src/a.ts", { exports: [{ name: "a1", line: 9 }], types: [{ name: "T", line: 2 }], unlisted: [{ name: "u05" }] }),
      knipIssue("pkg/package.json", { dependencies: [{ name: "zz" }], devDependencies: [{ name: "aa" }] }),
      knipIssue("package.json", { dependencies: [{ name: "mm" }] }),
    ],
  };
  const deadCode = censusWithFakeKnip({ STDOUT_FILE: tmpJson(sample) });
  assert.deepEqual(deadCode.unusedExports[0], { path: "src/a.ts", name: "T", line: 2 });
  assert.deepEqual(deadCode.unusedExports[1], { path: "src/a.ts", name: "a1", line: 9 });
  assert.deepEqual(deadCode.unusedExports[2], { path: "src/z.ts", name: "e54", line: 1 });
  assert.equal(deadCode.unusedExports.length, 50);
  assert.equal(deadCode.unusedExportCount, 57);
  assert.deepEqual(deadCode.unusedDeps, [
    { name: "mm", manifest: "package.json", dev: false },
    { name: "aa", manifest: "pkg/package.json", dev: true },
    { name: "zz", manifest: "pkg/package.json", dev: false },
  ]);
  assert.deepEqual(deadCode.unlistedDeps[0], { name: "u00", path: "src/z.ts" });
  assert.deepEqual(deadCode.unlistedDeps[5], { name: "u05", path: "src/a.ts" });
  assert.deepEqual(deadCode.unlistedDeps[6], { name: "u05", path: "src/z.ts" });
  assert.equal(deadCode.unlistedDeps.length, 20);
  assert.equal(deadCode.unlistedDepCount, 26);
});

test("knip invalid JSON is failed and jscpd still runs", () => {
  const jscpd = fakeBin(fs.mkdtempSync(path.join(os.tmpdir(), "audit-bin-")), "jscpd");
  const deadCode = censusWithFakeKnip(
    { STDOUT_FILE: tmpJson("not json") },
    { extraEnv: { AUDIT_JSCPD_BIN: jscpd, FAKE_JSCPD_REPORT_FILE: path.join(TOOL_SAMPLES, "jscpd-sample.json") } },
  );
  assert.equal(deadCode.tools.knip.status, "failed");
  assert.ok(deadCode.tools.knip.message.length > 0);
  assert.deepEqual(knipLists(deadCode), {});
  assert.equal(deadCode.tools.jscpd.status, "ran");
  assert.equal(deadCode.dupeCount, 3);
});

test("jscpd failing to make its temp dir is its own failed status and knip's results stay", () => {
  const { dir } = makeTmpRepo();
  const bins = fs.mkdtempSync(path.join(os.tmpdir(), "audit-bin-"));
  const vars = {
    AUDIT_KNIP_BIN: fakeBin(bins, "knip"),
    AUDIT_JSCPD_BIN: fakeBin(bins, "jscpd"),
    FAKE_KNIP_STDOUT_FILE: KNIP_SAMPLE,
    TMPDIR: path.join(bins, "missing"),
  };
  const census = withEnv(vars, () => runCensus(dir, { trusted: true }));
  assert.equal(census.errors?.deadCode, undefined);
  assert.equal(census.deadCode.tools.knip.status, "ran");
  assert.deepEqual(knipLists(census.deadCode), KNIP_SAMPLE_LISTS);
  assert.equal(census.deadCode.tools.jscpd.status, "failed");
  assert.match(census.deadCode.tools.jscpd.message, /mkdtemp/);
  assert.equal("dupes" in census.deadCode, false);
});

test("knip non-zero exit is failed with stderr tail", () => {
  const deadCode = censusWithFakeKnip({ EXIT: "2", STDERR: `${"e".repeat(400)}TAIL` });
  assert.equal(deadCode.tools.knip.status, "failed");
  assert.ok(deadCode.tools.knip.message.length <= 300);
  assert.ok(deadCode.tools.knip.message.endsWith("TAIL"), deadCode.tools.knip.message);
});

test("knip timeout is timed-out", () => {
  const started = Date.now();
  const deadCode = censusWithFakeKnip({ SLEEP_MS: "60000" }, { extraEnv: { AUDIT_TOOL_TIMEOUT_MS: "500" } });
  assert.equal(deadCode.tools.knip.status, "timed-out");
  assert.equal(typeof deadCode.tools.knip.secs, "number");
  assert.deepEqual(knipLists(deadCode), {});
  assert.ok(Date.now() - started < 30_000, "the timeout must cut the run short");
});

test("knip valid JSON missing a key is unrecognised", () => {
  const deadCode = censusWithFakeKnip({ STDOUT_FILE: tmpJson({ files: [] }), VERSION: "5.88.1" });
  assert.deepEqual(deadCode.tools.knip, { status: "failed", message: "unrecognised knip 5.88.1 output" });
  assert.deepEqual(knipLists(deadCode), {});
});

test("knip --version failure gives version null and still runs", () => {
  const deadCode = censusWithFakeKnip({ STDOUT_FILE: KNIP_SAMPLE, VERSION_EXIT: "1" });
  assert.equal(deadCode.tools.knip.status, "ran");
  assert.equal(deadCode.tools.knip.version, null);
});

test("knip stderr noise with exit 0 still ran", () => {
  const deadCode = censusWithFakeKnip({ STDOUT_FILE: KNIP_SAMPLE, STDERR: "warning: x" });
  assert.equal(deadCode.tools.knip.status, "ran");
  assert.deepEqual(knipLists(deadCode), KNIP_SAMPLE_LISTS);
});

/** Runs the census on `dir` (default: a fresh fixture copy) with jscpd pointed at the fake; `fakeEnv` keys get the FAKE_JSCPD_ prefix. */
function censusWithFakeJscpd(fakeEnv, dir = makeTmpRepo().dir) {
  const bin = fakeBin(fs.mkdtempSync(path.join(os.tmpdir(), "audit-bin-")), "jscpd");
  const vars = { AUDIT_JSCPD_BIN: bin };
  for (const [name, value] of Object.entries(fakeEnv)) vars[`FAKE_JSCPD_${name}`] = value;
  return withEnv(vars, () => runCensus(dir)).deadCode;
}

/** The args of the first call recorded by the fake (the `--version` call records nothing). */
function recordedArgs(recordFile) {
  return JSON.parse(fs.readFileSync(recordFile, "utf8").trim().split("\n")[0]).args;
}

function argValue(args, flag) {
  return args[args.indexOf(flag) + 1];
}

const JSCPD_SAMPLE = path.join(TOOL_SAMPLES, "jscpd-sample.json");

/** The first call the fake recorded (the `--version` call records nothing). */
function recordedCall(recordFile) {
  return JSON.parse(fs.readFileSync(recordFile, "utf8").trim().split("\n")[0]);
}

test("jscpd recorded report parses, sorts and rounds; temp dir removed", () => {
  const record = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "audit-rec-")), "rec.jsonl");
  const dir = makeTmpRepo().dir;
  const deadCode = censusWithFakeJscpd({ REPORT_FILE: JSCPD_SAMPLE, RECORD: record }, dir);
  const { jscpd } = deadCode.tools;
  assert.equal(jscpd.status, "ran");
  assert.equal(jscpd.source, "env");
  assert.equal(jscpd.version, "9.9.9");
  assert.equal(typeof jscpd.secs, "number");
  assert.deepEqual(deadCode.dupes.map((d) => [d.lines, d.a.path]), [[30, "src/d.ts"], [12, "src/a.ts"], [12, "src/b.ts"]]);
  assert.deepEqual(deadCode.dupes[0].b, { path: "src/e.ts", start: 1, end: 42 });
  assert.equal(deadCode.dupeCount, 3);
  assert.equal(deadCode.dupePercent, 12.3);
  const args = recordedArgs(record);
  assert.equal(fs.existsSync(argValue(args, "--output")), false, "the --output temp dir must be removed");
  assert.equal(argValue(args, "--max-lines"), "100000");
  assert.equal(argValue(args, "--max-size"), "1mb");
  const ignore = argValue(args, "--ignore");
  assert.ok(ignore.includes("**/node_modules/**"), ignore);
  assert.ok(ignore.includes("**/__tests__/**"), ignore);
  // jscpd runs from the census-owned --output dir, never the checkout, and scans the censused dir by its real path (#71).
  const { cwd } = recordedCall(record);
  assert.notEqual(cwd, dir);
  assert.equal(cwd, argValue(args, "--output"));
  assert.equal(args.at(-1), fs.realpathSync(dir));
  assert.ok(!args.includes("."), args.join(" "));
  assert.ok(args.includes("--noSymlinks"), args.join(" "));
});

/** The `--ignore` entries jscpd got for the repo at `dir`, and that repo's real path. */
function jscpdIgnoreOf(dir) {
  const record = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "audit-rec-")), "rec.jsonl");
  censusWithFakeJscpd({ REPORT_FILE: JSCPD_SAMPLE, RECORD: record }, dir);
  return { entries: argValue(recordedArgs(record), "--ignore").split(","), root: fs.realpathSync(dir) };
}
/** The same for a repo of `files`, written at `options.dir` (default: a fresh tmpdir). */
function jscpdIgnore(files, options) {
  return jscpdIgnoreOf(writeRepo(Object.fromEntries(files.map((rel) => [rel, rel === "package.json" ? "{}\n" : "const x = 1;\n"])), options));
}
const NAMED_DIR_FILES = ["package.json", "dist/x.js", "src/coverage/c.ts"];

test("jscpd ignore 7: in git, a build-output name no source uses and the never-source names, every entry anchored at the scanned dir", () => {
  const { entries, root } = jscpdIgnore(NAMED_DIR_FILES);
  assert.ok(entries.includes(`${root}/**/dist/**`), entries.join("\n"));
  assert.ok(entries.includes(`${root}/**/node_modules/**`), entries.join("\n"));
  assert.deepEqual(entries.filter((e) => e.includes("coverage") || !e.startsWith(`${root}/`)), []);
});

test("jscpd ignore 8: without git, the build-output names at any depth too", () => {
  const { entries, root } = jscpdIgnore(NAMED_DIR_FILES, { git: false });
  for (const name of ["dist", "coverage", "node_modules"]) assert.ok(entries.includes(`${root}/**/${name}/**`), entries.join("\n"));
});

test("jscpd ignore 9: a comma or a glob character in the scanned path is written as ?, so no entry is split or misread", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "audit-scope-")), "a,b (c) [d]");
  const { entries, root } = jscpdIgnore(NAMED_DIR_FILES, { dir });
  assert.ok(entries.includes(`${path.dirname(root)}/a?b ?c? ?d?/**/dist/**`), entries.join("\n"));
  assert.equal(entries.length, jscpdIgnore(NAMED_DIR_FILES).entries.length);
});

test("jscpd ignore 10: in git, a name that source uses is left out folder by folder: each one on disk that holds no JS or TS file of the census", () => {
  const dir = writeRepo({
    "package.json": "{}\n", "packages/a/package.json": "{}\n", "packages/a/.gitignore": "dist\n", "packages/a/src/x.js": "x;\n",
    "src/dist/s.ts": "s;\n", "web/dist/.gitignore": "*\n!.gitignore\n", "py/build/b.py": "b = 1\n",
  });
  for (const rel of ["packages/a/dist/x.js", "dist/y.js", "src/dist/dist/z.js", "web/dist/w.js", "new/pkg/dist/v.js", "node_modules/p/dist/i.js"]) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), "y;\n");
  }
  fs.mkdirSync(path.join(dir, "app"));
  fs.symlinkSync("../new", path.join(dir, "app", "dist"));
  const { entries, root } = jscpdIgnoreOf(dir);
  const named = entries.filter((e) => /\/(dist|build|coverage|target|vendor)\//.test(e.slice(root.length))).map((e) => e.slice(root.length + 1));
  assert.deepEqual(named.sort(), [
    "**/build/**", "**/coverage/**", "**/target/**", "**/vendor/**",
    "app/dist/**", "dist/**", "new/pkg/dist/**", "packages/a/dist/**", "src/dist/dist/**", "web/dist/**",
  ]);
});

test("jscpd names are rebased to the censused dir", () => {
  const dir = makeTmpRepo().dir;
  const root = fs.realpathSync(dir);
  const file = (name) => ({ name, start: 1, end: 9 });
  const duplicates = [
    { format: "typescript", lines: 3, fragment: "", tokens: 0, firstFile: file(`${root}/src/a.ts`), secondFile: file("/elsewhere/x.ts") },
    { format: "typescript", lines: 2, fragment: "", tokens: 0, firstFile: file("@SCAN_REL@/src/b.ts"), secondFile: file("./src/c.ts") },
  ];
  const deadCode = censusWithFakeJscpd({ REPORT_FILE: tmpJson({ statistics: { total: { percentage: 1 } }, duplicates }) }, dir);
  assert.equal(deadCode.tools.jscpd.status, "ran");
  assert.deepEqual(deadCode.dupes.map((d) => [d.a.path, d.b.path]), [["src/a.ts", "/elsewhere/x.ts"], ["src/b.ts", "src/c.ts"]]);
});

test("jscpd never sees the checkout's own config", () => {
  const dir = makeTmpRepo().dir;
  fs.writeFileSync(path.join(dir, ".jscpd.json"), JSON.stringify({ blame: true, store: "x" }));
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ ...manifest, jscpd: { blame: true } }));
  const record = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "audit-rec-")), "rec.jsonl");
  censusWithFakeJscpd({ REPORT_FILE: JSCPD_SAMPLE, RECORD: record }, dir);
  const call = recordedCall(record);
  assert.equal(call.cwdHasJscpdJson, false);
  assert.equal(call.cwdHasPackageJson, false);
});

test("jscpd dupes are capped at 30 with the true count", () => {
  const file = (n) => ({ name: `src/f${String(n).padStart(2, "0")}.ts`, start: 1, end: n });
  const duplicates = Array.from({ length: 35 }, (_, i) => ({ format: "typescript", lines: i + 1, fragment: "", tokens: 0, firstFile: file(i + 1), secondFile: file(i + 1) }));
  const deadCode = censusWithFakeJscpd({ REPORT_FILE: tmpJson({ statistics: { total: { percentage: 7 } }, duplicates }) });
  assert.equal(deadCode.dupes.length, 30);
  assert.equal(deadCode.dupes[0].lines, 35);
  assert.equal(deadCode.dupes[29].lines, 6);
  assert.equal(deadCode.dupeCount, 35);
  assert.equal(deadCode.dupePercent, 7);
});

test("jscpd valid JSON of the wrong shape is unrecognised", () => {
  const span = { name: "src/a.ts", start: 1, end: 9 };
  const stats = { total: { percentage: 1 } };
  const shapes = {
    "missing duplicates": { statistics: stats },
    "non-array duplicates": { statistics: stats, duplicates: {} },
    "missing statistics": { duplicates: [] },
    "non-numeric percentage": { statistics: { total: { percentage: "1" } }, duplicates: [] },
    "duplicate missing a span": { statistics: stats, duplicates: [{ lines: 3, firstFile: span }] },
    "span missing its end": { statistics: stats, duplicates: [{ lines: 3, firstFile: span, secondFile: { name: "src/b.ts", start: 1 } }] },
    "non-numeric lines": { statistics: stats, duplicates: [{ lines: "3", firstFile: span, secondFile: span }] },
  };
  for (const [label, json] of Object.entries(shapes)) {
    const deadCode = censusWithFakeJscpd({ REPORT_FILE: tmpJson(json) });
    assert.deepEqual(deadCode.tools.jscpd, { status: "failed", message: "unrecognised jscpd 9.9.9 output" }, label);
    assert.ok(!("dupes" in deadCode), label);
  }
});

test("jscpd exit 2 is failed and temp dir removed", () => {
  const record = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "audit-rec-")), "rec.jsonl");
  const deadCode = censusWithFakeJscpd({ EXIT: "2", RECORD: record });
  assert.equal(deadCode.tools.jscpd.status, "failed");
  assert.ok(!("dupes" in deadCode));
  assert.equal(fs.existsSync(argValue(recordedArgs(record), "--output")), false);
});

test("jscpd no report on a repo without non-test JS/TS is ran with zero dupes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-nojs-"));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "x" }));
  fs.writeFileSync(path.join(dir, "README.md"), "# x\n");
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src", "x.test.ts"), "export {};\n");
  const deadCode = censusWithFakeJscpd({}, dir);
  assert.equal(deadCode.tools.jscpd.status, "ran");
  assert.deepEqual(deadCode.dupes, []);
  assert.equal(deadCode.dupeCount, 0);
  assert.equal(deadCode.dupePercent, 0);
});

test("jscpd no report on the fixture is failed", () => {
  const deadCode = censusWithFakeJscpd({});
  assert.equal(deadCode.tools.jscpd.status, "failed");
  assert.equal(deadCode.tools.jscpd.message, "jscpd wrote no report");
});

// --- discovery: env seam, then PATH — never the audited repo's node_modules (#17) ---

const KNIP_FIXTURE = path.join(TOOL_SAMPLES, "knip-fixture.json");

/**
 * Runs the census CLI with `--trusted` on `target` with PATH = `pathDir` and the knip seam deleted so discovery runs (jscpd's seam stays "" unless
 * `extra` deletes it too). Returns the parsed deadCode.
 */
function discoverCensus(target, pathDir, extra = {}, cwd = undefined) {
  const env = cliEnv({ PATH: pathDir, AUDIT_KNIP_BIN: undefined, FAKE_KNIP_STDOUT_FILE: KNIP_FIXTURE, ...extra });
  const out = runCensusCli(target, env, ["--trusted"], cwd);
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout).deadCode;
}

function tmpRecord() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "audit-rec-")), "rec.jsonl");
}

function firstRecord(recordFile) {
  return JSON.parse(fs.readFileSync(recordFile, "utf8").trim().split("\n")[0]);
}

/**
 * Plants an executable `node_modules/.bin/<name>` (default knip) in `root`, the way an untrusted checkout could: on any invocation, `--version` included, it
 * writes a marker file outside the repo. Returns the marker's path, which must never exist after a census.
 */
function plantRepoKnip(root, name = "knip") {
  const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "audit-planted-")), "ran");
  const binDir = path.join(root, "node_modules", ".bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, name), `#!/bin/sh\necho planted >> '${marker}'\necho '{}'\n`, { mode: 0o755 });
  return marker;
}

test("a repo-local node_modules/.bin/knip is reported not-installed and never executed", () => {
  const { dir } = makeTmpRepo();
  const marker = plantRepoKnip(dir);
  const deadCode = discoverCensus(dir, isolatedPathDir());
  assert.deepEqual(deadCode.tools.knip, { status: "not-installed" });
  assert.equal(fs.existsSync(marker), false, "the repo's own knip ran");
});

test("with a repo-local knip and one on PATH, the PATH knip runs and the repo's does not", () => {
  const { dir } = makeTmpRepo();
  const marker = plantRepoKnip(dir);
  const pathDir = isolatedPathDir();
  fakeBin(pathDir, "knip");
  const record = tmpRecord();
  const deadCode = discoverCensus(dir, pathDir, { FAKE_KNIP_RECORD: record });
  assert.equal(deadCode.tools.knip.status, "ran");
  assert.equal(deadCode.tools.knip.source, "path");
  assert.ok(fs.existsSync(record), "the PATH knip did not run");
  assert.equal(fs.existsSync(marker), false, "the repo's own knip ran");
});

/** discoverCensus with jscpd's seam deleted too, so both tools are discovered on the PATH made of `entries` and then an isolated dir. */
function discoverJscpd(target, entries, { extra = {}, cwd } = {}) {
  const pathValue = [...entries, isolatedPathDir()].join(path.delimiter);
  return discoverCensus(target, pathValue, { AUDIT_JSCPD_BIN: undefined, ...extra }, cwd);
}

function assertJscpdRefused(deadCode, marker) {
  assert.deepEqual(deadCode.tools.jscpd, { status: "not-installed" });
  assert.equal(fs.existsSync(marker), false, "the checkout's jscpd ran");
}

test("a relative PATH entry is skipped, so the checkout's jscpd does not run from a census started in it", () => {
  const { dir } = makeTmpRepo({ git: true });
  const marker = plantRepoKnip(dir, "jscpd");
  assertJscpdRefused(discoverJscpd(dir, ["./node_modules/.bin"], { cwd: dir }), marker);
});

test("an absolute PATH entry inside a checkout without git is skipped", () => {
  const { dir } = makeTmpRepo();
  const marker = plantRepoKnip(dir, "jscpd");
  assertJscpdRefused(discoverJscpd(dir, [path.join(dir, "node_modules", ".bin")]), marker);
});

test("the search goes on past the checkout's jscpd to the next PATH entry", () => {
  const { dir } = makeTmpRepo({ git: true });
  const marker = plantRepoKnip(dir, "jscpd");
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-bin-"));
  fakeBin(binDir, "jscpd");
  const record = tmpRecord();
  const extra = { FAKE_JSCPD_RECORD: record, FAKE_JSCPD_REPORT_FILE: JSCPD_SAMPLE };
  const deadCode = discoverJscpd(dir, [path.join(dir, "node_modules", ".bin"), binDir], { extra });
  assert.equal(deadCode.tools.jscpd.status, "ran");
  assert.equal(deadCode.tools.jscpd.source, "path");
  assert.ok(fs.existsSync(record), "the PATH jscpd did not run");
  assert.equal(fs.existsSync(marker), false, "the checkout's jscpd ran");
});

test("a package census refuses the jscpd of the git checkout above it", () => {
  const { dir } = makeTmpRepo({
    git: true,
    mutate: (root) => {
      fs.mkdirSync(path.join(root, "packages", "a"), { recursive: true });
      fs.writeFileSync(path.join(root, "packages", "a", "package.json"), '{ "name": "a" }\n');
    },
  });
  const marker = plantRepoKnip(dir, "jscpd");
  assertJscpdRefused(discoverJscpd(path.join(dir, "packages", "a"), [path.join(dir, "node_modules", ".bin")]), marker);
});

test("a jscpd outside the checkout that links into it is skipped", () => {
  const { dir } = makeTmpRepo({ git: true });
  const marker = plantRepoKnip(dir, "jscpd");
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-bin-"));
  fs.symlinkSync(path.join(dir, "node_modules", ".bin", "jscpd"), path.join(binDir, "jscpd"));
  assertJscpdRefused(discoverJscpd(dir, [binDir]), marker);
});

test("a jscpd inside the checkout that links out of it is skipped, also when PATH reaches the checkout through a link", () => {
  const { dir } = makeTmpRepo({ git: true });
  const binDir = path.join(dir, "node_modules", ".bin");
  fakeBin(binDir, "jscpd");
  const alias = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "audit-alias-")), "repo");
  fs.symlinkSync(dir, alias);
  for (const entry of [binDir, path.join(alias, "node_modules", ".bin")]) {
    const record = tmpRecord();
    const deadCode = discoverJscpd(dir, [entry], { extra: { FAKE_JSCPD_RECORD: record } });
    assert.deepEqual(deadCode.tools.jscpd, { status: "not-installed" }, entry);
    assert.equal(fs.existsSync(record), false, "the linked jscpd ran");
  }
});

test("knip on PATH runs from the workspace root for a package census (git copy)", () => {
  const { dir } = makeTmpRepo({ git: true });
  const pathDir = isolatedPathDir();
  fakeBin(pathDir, "knip");
  const record = tmpRecord();
  const deadCode = discoverCensus(path.join(dir, "client"), pathDir, { FAKE_KNIP_RECORD: record });
  assert.equal(deadCode.tools.knip.source, "path");
  const { cwd, args } = firstRecord(record);
  assert.equal(cwd, fs.realpathSync(dir));
  assert.equal(args[args.indexOf("--workspace") + 1], "client");
  assert.deepEqual(deadCode.unusedFiles, ["src/App.tsx"]);
  assert.deepEqual(deadCode.unusedDeps, [{ name: "react", manifest: "package.json", dev: false }]);
});

test("no ancestor walk without git", () => {
  const { dir } = makeTmpRepo();
  const pathDir = isolatedPathDir();
  fakeBin(pathDir, "knip");
  const record = tmpRecord();
  const deadCode = discoverCensus(path.join(dir, "client"), pathDir, { FAKE_KNIP_RECORD: record });
  assert.equal(deadCode.tools.knip.status, "ran");
  assert.equal(deadCode.tools.knip.source, "path");
  const { cwd, args } = firstRecord(record);
  assert.equal(cwd, fs.realpathSync(path.join(dir, "client")));
  assert.ok(!args.includes("--workspace"), args.join(" "));
});

test("a settings-only pnpm-workspace.yaml above the censused dir is not a workspace root for knip", () => {
  const dir = writeRepo({
    "package.json": "{}\n",
    "pnpm-workspace.yaml": SETTINGS_ONLY_PNPM,
    "pkg/package.json": '{ "name": "pkg" }\n',
    "pkg/a.ts": "export const a = 1;\n",
  });
  const pathDir = isolatedPathDir();
  fakeBin(pathDir, "knip");
  const record = tmpRecord();
  const deadCode = discoverCensus(path.join(dir, "pkg"), pathDir, { FAKE_KNIP_RECORD: record });
  assert.equal(deadCode.tools.knip.status, "ran");
  const { cwd, args } = firstRecord(record);
  assert.equal(cwd, fs.realpathSync(path.join(dir, "pkg")));
  assert.ok(!args.includes("--workspace"), args.join(" "));
});

test("a pnpm-workspace.yaml with its list in flow form above the censused dir is a workspace root for knip", () => {
  const dir = writeRepo({
    "package.json": "{}\n",
    "pnpm-workspace.yaml": 'packages: ["pkg"]\n',
    "pkg/package.json": '{ "name": "pkg" }\n',
    "pkg/a.ts": "export const a = 1;\n",
  });
  const pathDir = isolatedPathDir();
  fakeBin(pathDir, "knip");
  const record = tmpRecord();
  discoverCensus(path.join(dir, "pkg"), pathDir, { FAKE_KNIP_RECORD: record });
  const { cwd, args } = firstRecord(record);
  assert.equal(cwd, fs.realpathSync(dir));
  assert.equal(args[args.indexOf("--workspace") + 1], "pkg");
});

// One rule, two readers: what meta.workspaces reports for the root, and whether knip runs from that root for a census of one package.
for (const [name, workspaces, packages] of [
  ["a list", ["packages/*"], ["packages/*"]],
  ["an object with a packages list", { packages: ["packages/*"], nohoist: ["x"] }, ["packages/*"]],
  ["a list whose other items are no globs", ["", 1, null, "packages/*"], ["packages/*"]],
  ["an empty list", [], null],
  ["an object without a packages list", { nohoist: ["x"] }, null],
  ["an object whose packages is a string", { packages: "packages/*" }, null],
  ["a string", "packages/*", null],
  ["null", null, null],
  ["no field", undefined, null],
]) {
  test(`package.json workspaces, ${name}: ${packages ? "an npm workspace and knip's root" : "no workspace, and knip runs in the package"}`, () => {
    const dir = writeRepo({
      "package.json": JSON.stringify({ name: "root", workspaces }),
      "packages/a/package.json": '{ "name": "a" }\n',
      "packages/a/x.ts": "export const x = 1;\n",
    });
    assert.deepEqual(runCensus(dir).meta.workspaces, packages ? { type: "npm", packages } : { type: null, packages: [] });
    const pathDir = isolatedPathDir();
    fakeBin(pathDir, "knip");
    const record = tmpRecord();
    discoverCensus(path.join(dir, "packages", "a"), pathDir, { FAKE_KNIP_RECORD: record });
    assert.equal(firstRecord(record).cwd, fs.realpathSync(packages ? dir : path.join(dir, "packages", "a")));
  });
}

test("a package.json with workspaces that starts with a byte order mark, above the censused dir, is a workspace root for knip", () => {
  const dir = writeRepo({
    "package.json": '\uFEFF{ "workspaces": ["packages/*"] }',
    "packages/a/package.json": '{ "name": "a" }\n',
    "packages/a/x.ts": "export const x = 1;\n",
  });
  const pathDir = isolatedPathDir();
  fakeBin(pathDir, "knip");
  const record = tmpRecord();
  discoverCensus(path.join(dir, "packages", "a"), pathDir, { FAKE_KNIP_RECORD: record });
  const { cwd, args } = firstRecord(record);
  assert.equal(cwd, fs.realpathSync(dir));
  assert.equal(args[args.indexOf("--workspace") + 1], "packages/a");
});

test("census of the workspace root passes no workspace flag", () => {
  const { dir } = makeTmpRepo({ git: true });
  const pathDir = isolatedPathDir();
  fakeBin(pathDir, "knip");
  const record = tmpRecord();
  const deadCode = discoverCensus(dir, pathDir, { FAKE_KNIP_RECORD: record });
  const { cwd, args } = firstRecord(record);
  assert.ok(!args.includes("--workspace"), args.join(" "));
  assert.equal(cwd, fs.realpathSync(dir));
  assert.deepEqual(deadCode.unusedFiles, ["client/src/App.tsx", "server/index.test.ts", "vitest.config.ts"]);
});

test("knip found on PATH has source path", () => {
  const { dir } = makeTmpRepo();
  const pathDir = isolatedPathDir();
  fakeBin(pathDir, "knip");
  assert.equal(discoverCensus(dir, pathDir).tools.knip.source, "path");
});

test("knip from the env seam and jscpd from PATH", () => {
  const { dir } = makeTmpRepo();
  const knip = fakeBin(fs.mkdtempSync(path.join(os.tmpdir(), "audit-bin-")), "knip");
  const pathDir = isolatedPathDir();
  fakeBin(pathDir, "jscpd");
  const deadCode = discoverCensus(dir, pathDir, { AUDIT_KNIP_BIN: knip, AUDIT_JSCPD_BIN: undefined, FAKE_JSCPD_REPORT_FILE: JSCPD_SAMPLE });
  assert.equal(deadCode.tools.knip.source, "env");
  assert.equal(deadCode.tools.jscpd.source, "path");
  assert.equal(deadCode.dupeCount, 3);
  assert.equal(deadCode.unusedFileCount, 3);
});

test("a non-executable knip on PATH is skipped", () => {
  const { dir } = makeTmpRepo();
  const pathDir = isolatedPathDir();
  fs.writeFileSync(path.join(pathDir, "knip"), "#!/bin/sh\nexit 1\n", { mode: 0o644 });
  assert.deepEqual(discoverCensus(dir, pathDir).tools.knip, { status: "not-installed" });
});

test('AUDIT_KNIP_BIN="" wins over knip on PATH and in node_modules/.bin', () => {
  const { dir } = makeTmpRepo();
  const marker = plantRepoKnip(dir);
  const pathDir = isolatedPathDir();
  fakeBin(pathDir, "knip");
  const record = tmpRecord();
  const deadCode = discoverCensus(dir, pathDir, { AUDIT_KNIP_BIN: "", FAKE_KNIP_RECORD: record });
  assert.deepEqual(deadCode.tools.knip, { status: "not-installed" });
  assert.equal(fs.existsSync(record), false, "the PATH knip ran");
  assert.equal(fs.existsSync(marker), false, "the repo's own knip ran");
});

test("knip output with a category turned off by the repo's knip config still ran", () => {
  const deadCode = censusWithFakeKnip({ STDOUT_FILE: path.join(TOOL_SAMPLES, "knip-types-off.json"), VERSION: "5.88.1" });
  assert.equal(deadCode.tools.knip.status, "ran");
  assert.deepEqual(deadCode.unusedExports, [{ path: "src/used.ts", name: "unusedFn", line: 5 }]);
  assert.equal(deadCode.unusedExportCount, 1);
  assert.deepEqual(deadCode.unusedFiles, KNIP_SAMPLE_LISTS.unusedFiles);
  assert.deepEqual(deadCode.unusedDeps, KNIP_SAMPLE_LISTS.unusedDeps);
  assert.deepEqual(deadCode.unlistedDeps, KNIP_SAMPLE_LISTS.unlistedDeps);
});

// --- Task 2: line counting, LOC denominators, per-dimension deep scope ------------------------------------------------------------------------------

import { isSourceFile, isDocFile } from "../source-paths.mjs";
import { DIMENSIONS, GREP_DIMENSIONS, SCRIPT_DIMENSIONS, isScriptDim } from "../dimensions.mjs";

const GIT_ID = ["-c", "user.name=t", "-c", "user.email=t@t"];

/** Writes `files` ({ rel: content }) into a fresh tmpdir (or `root/sub` when given) and, with `git`, commits them. Returns the dir. */
function writeRepo(files, { git = true, dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-scope-")) } = {}) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  if (git) {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", [...GIT_ID, "commit", "-q", "-m", "c1"], { cwd: dir });
  }
  return dir;
}

const SCOPE_LAYOUT = {
  "server/a.ts": 'import { spawn } from "child_process";\nspawn("ls");\n',
  "server/b.ts": "export const b = 1;\n",
  "client/c.tsx": "export const C = () => null;\n",
  "lib/d.ts": "export const d = 2;\n",
  "src/a.test.ts": "import { a } from '../server/a';\n",
  "vitest.config.ts": "export default {};\n",
  ".env": "SECRET=1\n",
  ".env.example": "SECRET=\n",
  "prisma/schema.prisma": "model X { id Int @id }\n",
  "db/migrations/001.sql": "create table y (x int);\n",
  "knex.config.js": "const q = `SELECT x FROM y`;\n",
  "README.md": "# r\n",
  "docs/ü file.md": "# u\n",
};
const FIVE_SOURCE = ["client/c.tsx", "db/migrations/001.sql", "lib/d.ts", "server/a.ts", "server/b.ts"];

test("DIMENSIONS is the report order and db is the only grep dimension", () => {
  assert.deepEqual(DIMENSIONS, ["architecture", "fe-be", "db", "runtime", "tests", "docs", "bugs", "security", "dependencies"]);
  assert.deepEqual(GREP_DIMENSIONS, ["db"]);
  assert.equal(isSourceFile("src/a.test.ts"), false);
  assert.equal(isDocFile("docs/x.md"), true);
});

test("loc.source sums isSourceFile files only; loc.docs isDocFile files only", () => {
  const dir = writeRepo({
    "src/x.ts": "1\n2\n3\n",
    "src/x.test.ts": "1\n2\n",
    "vitest.config.ts": "1\n",
    "data.json": "{\n}\n",
    "README.md": "a\nb\n",
    "notes.md": "n\n",
  });
  const census = runCensus(dir);
  assert.deepEqual(census.loc, { source: 3, docs: 2 });
});

test("isDocFile skips the ignored doc dirs (docs/superpowers/) at any depth, and only those", () => {
  const ignored = ["docs/superpowers/specs/s.md", "docs/superpowers/plans/p.md", "docs/superpowers/x.md", "pkg/docs/superpowers/specs/s.md", "docs/superpowers/README.md"];
  for (const p of ignored) assert.equal(isDocFile(p), false, p);
  for (const p of ["docs/superpowers.md", "docs/a/superpowers/x.md", "superpowers/docs/x.md", "docs/superpowersX/x.md", "superpowers/README.md"]) {
    assert.equal(isDocFile(p), true, p);
  }
});

test("docs/superpowers/ markdown is neither in the docs section, the docs scope nor loc.docs", () => {
  const dir = writeRepo({
    "README.md": "a\nb\n",
    "docs/guide.md": "g\n",
    "docs/superpowers/specs/2026-01-01-x-design.md": "1\n2\n3\n4\n[dead](nope.md)\n",
    "docs/superpowers/plans/2026-01-01-x.md": "1\n2\n3\n",
  });
  const census = runCensus(dir);
  assert.deepEqual(census.docs.docs.map((d) => d.path), ["README.md", "docs/guide.md"]);
  assert.deepEqual(census.scope.docs.files, ["README.md", "docs/guide.md"]);
  assert.equal(census.loc.docs, 3);
});

test("deep scope per dimension on one layout", () => {
  const census = runCensus(writeRepo(SCOPE_LAYOUT));
  const s = census.scope;
  assert.deepEqual(Object.keys(s).sort(), [...DIMENSIONS].sort());
  // client/c.tsx is under a frontend folder and matches no security keyword, so it is not in security's scope.
  assert.deepEqual(s.security.files, [".env", "db/migrations/001.sql", "lib/d.ts", "server/a.ts", "server/b.ts"]);
  assert.equal(s.security.hits, undefined);
  for (const f of ["prisma/schema.prisma", "db/migrations/001.sql", "knex.config.js"]) assert.ok(s.db.files.includes(f), f);
  assert.deepEqual(s.db.hits, ["db/migrations/001.sql", "knex.config.js", "prisma/schema.prisma"]);
  assert.equal(s.runtime.hits, undefined);
  for (const f of ["server/a.ts", "server/b.ts", "prisma/schema.prisma"]) assert.ok(s.runtime.files.includes(f), f);
  assert.deepEqual(s.architecture.files, FIVE_SOURCE);
  assert.deepEqual(s.bugs.files, FIVE_SOURCE);
  assert.equal(s.architecture.hits, undefined);
  // src/a.test.ts imports ../server/a, so server is not zero-test: server/b.ts drops out, server/a.ts stays by its test stem.
  assert.deepEqual(s.tests.files, [...FIVE_SOURCE.filter((f) => f !== "server/b.ts"), "src/a.test.ts", "vitest.config.ts"].sort());
  assert.deepEqual(s.docs.files, ["README.md", "docs/ü file.md"]);
  assert.deepEqual(s["fe-be"].files, ["client/c.tsx", "server/a.ts", "server/b.ts"]);
  for (const dim of GREP_DIMENSIONS) for (const h of s[dim].hits) assert.ok(s[dim].files.includes(h), `${dim} hit ${h} in files`);
});

test("package run: scope paths are relative to the package and exclude siblings", () => {
  const files = {};
  for (const [rel, content] of Object.entries(SCOPE_LAYOUT)) {
    files[`packages/api/${rel}`] = content;
    files[`packages/web/${rel}`] = content;
  }
  const root = writeRepo(files);
  const census = runCensus(path.join(root, "packages", "api"));
  assert.deepEqual(census.scope.security.files, [".env", "db/migrations/001.sql", "lib/d.ts", "server/a.ts", "server/b.ts"]);
  assert.deepEqual(census.scope.docs.files, ["README.md", "docs/ü file.md"]);
  for (const dim of DIMENSIONS) for (const f of census.scope[dim].files) assert.ok(!f.startsWith("packages/"), f);
});

// --- security scope: unmatched frontend files are left out -------------------------------------------------------------------------------------------

const PLAIN = "export const x = 1;\n";
const manifest = (deps, more = {}) => JSON.stringify({ name: "p", dependencies: Object.fromEntries(deps.map((d) => [d, "1.0.0"])), ...more });
const securityFiles = (files) => runCensus(writeRepo(files)).scope.security.files;

const SECURITY_LAYOUT = {
  "server/s.ts": PLAIN,
  "client/plain.ts": PLAIN,
  "client/sink.ts": 'localStorage.setItem("t", v);\n',
  "client/.env": "K=1\n",
  "client-tools/t.ts": PLAIN,
  "shared/x.ts": PLAIN,
  "scripts/y.ts": PLAIN,
};

test("security scope: only an unmatched file under a frontend folder is left out", () => {
  const expected = Object.keys(SECURITY_LAYOUT).filter((f) => f !== "client/plain.ts").sort();
  assert.deepEqual(securityFiles(SECURITY_LAYOUT), expected);
});

test("security scope: with no backend folder nothing is left out", () => {
  const { "server/s.ts": _server, ...rest } = SECURITY_LAYOUT;
  assert.deepEqual(securityFiles(rest), Object.keys(rest).sort());
});

test("security scope: a folder that is both frontend and backend keeps its files", () => {
  const files = securityFiles({ "server/s.ts": PLAIN, "app/package.json": manifest(["react", "express"]), "app/plain.ts": PLAIN });
  assert.ok(files.includes("app/plain.ts"));
});

for (const framework of ["next", "nuxt", "@remix-run/node", "@sveltejs/kit", "astro"]) {
  test(`security scope: a frontend folder whose package.json lists ${framework} keeps its files; one with only react does not`, () => {
    const files = securityFiles({
      "server/s.ts": PLAIN, "web/package.json": manifest(["react", framework]), "web/plain.ts": PLAIN,
      "ui/package.json": manifest(["react"]), "ui/plain.ts": PLAIN,
    });
    assert.ok(files.includes("web/plain.ts"));
    assert.ok(!files.includes("ui/plain.ts"));
  });
}

test("security scope: a full-stack framework in devDependencies counts too", () => {
  const web = JSON.stringify({ dependencies: { react: "1" }, devDependencies: { next: "1" } });
  assert.ok(securityFiles({ "server/s.ts": PLAIN, "web/package.json": web, "web/plain.ts": PLAIN }).includes("web/plain.ts"));
});

test("security scope: a framework's name in the description, or inside another package's name, is not a dependency on it", () => {
  const web = manifest(["react", "next-themes"], { description: "the next web client" });
  assert.ok(!securityFiles({ "server/s.ts": PLAIN, "web/package.json": web, "web/plain.ts": PLAIN }).includes("web/plain.ts"));
});

test("security scope: a package.json that is not JSON keeps its folder and does not fail the census", () => {
  const census = runCensus(writeRepo({ "server/s.ts": PLAIN, "web/package.json": "{ react", "web/plain.ts": PLAIN }));
  assert.equal(census.errors?.boundary, undefined);
  assert.equal(census.errors?.security, undefined);
  assert.ok(census.scope.security.files.includes("web/plain.ts"));
});

test("security scope: the nearest package.json decides — the folder's own, else the root's", () => {
  const root = { "package.json": manifest(["next"]), "server/s.ts": PLAIN, "web/plain.ts": PLAIN };
  assert.ok(securityFiles(root).includes("web/plain.ts"));
  assert.ok(!securityFiles({ ...root, "web/package.json": manifest(["react"]) }).includes("web/plain.ts"));
});

test("security scope: a folder named app is the server unless its own package.json lists a frontend framework", () => {
  const files = { "server/s.ts": PLAIN, "app/plain.ts": PLAIN, "client/plain.ts": PLAIN };
  const byName = securityFiles(files);
  assert.ok(byName.includes("app/plain.ts"));
  assert.ok(!byName.includes("client/plain.ts"));
  assert.ok(!securityFiles({ ...files, "app/package.json": manifest(["react"]) }).includes("app/plain.ts"));
  // A nested one goes by its last segment; its manifest makes it a package of its own.
  const nested = { "server/s.ts": PLAIN, "apps/app/package.json": manifest(["left-pad"]), "apps/app/plain.ts": PLAIN };
  assert.ok(securityFiles(nested).includes("apps/app/plain.ts"));
});

test("security scope: in nested frontend folders the innermost one decides", () => {
  // web/ has no package.json, so web/ui, which has one, is detected beside it.
  const files = { "server/s.ts": PLAIN, "web/plain.ts": PLAIN, "web/ui/package.json": manifest(["react", "next"]), "web/ui/plain.ts": PLAIN };
  const got = securityFiles(files);
  assert.ok(got.includes("web/ui/plain.ts"));
  assert.ok(!got.includes("web/plain.ts"));
});

test("security scope: a backend package that only mentions a frontend framework keeps its files", () => {
  const kept = {
    "services/billing": manifest(["hono"], { description: "Workers that react to billing events" }),
    "services/refunds": JSON.stringify({ dependencies: { hono: "1" }, devDependencies: { "eslint-plugin-react": "1" } }),
    "packages/mailer": manifest(["@react-email/components"]),
  };
  const files = {
    "apps/api/package.json": manifest(["express"]), "apps/api/s.ts": PLAIN, "packages/kit/package.json": manifest(["react"]), "packages/kit/plain.ts": PLAIN,
  };
  for (const [dir, text] of Object.entries(kept)) Object.assign(files, { [`${dir}/package.json`]: text, [`${dir}/plain.ts`]: PLAIN });
  const got = securityFiles(files);
  for (const dir of Object.keys(kept)) assert.ok(got.includes(`${dir}/plain.ts`), dir);
  assert.ok(!got.includes("packages/kit/plain.ts"), "a package that depends on react itself is a frontend");
});

test("security scope: a server package nested in a frontend folder keeps its files, by the package.json nearest to each file", () => {
  const files = {
    "server/s.ts": PLAIN,
    "frontend/package.json": JSON.stringify({ workspaces: ["apps/*"] }), "frontend/plain.ts": PLAIN,
    "frontend/apps/site/package.json": manifest(["react", "next"]), "frontend/apps/site/app/api/users/route.ts": PLAIN,
    "web/package.json": manifest(["react"]), "web/plain.ts": PLAIN,
    "web/bff/package.json": manifest(["express"]), "web/bff/src/index.ts": PLAIN,
    "web/broken/package.json": "{ nope", "web/broken/index.ts": PLAIN,
  };
  const got = securityFiles(files);
  for (const f of ["frontend/apps/site/app/api/users/route.ts", "web/bff/src/index.ts", "web/broken/index.ts"]) assert.ok(got.includes(f), f);
  for (const f of ["frontend/plain.ts", "web/plain.ts"]) assert.ok(!got.includes(f), f);
});

test("security scope: a backend framework in the root package.json does not make a frontend folder without its own a server", () => {
  const files = { "package.json": manifest(["express", "react"]), "server/s.ts": PLAIN, "client/src/plain.ts": PLAIN };
  assert.ok(!securityFiles(files).includes("client/src/plain.ts"));
});

test("securityScope: without a boundary section every source file stays, and nothing throws", () => {
  const source = ["client/a.ts", "server/b.ts"];
  const census = { security: { envFiles: [], grepHits: {} } };
  assert.deepEqual(securityScope(census, source, () => ({ exists: false, json: null })), source);
});

test("securityScope: a package.json that exists but could not be read keeps the folder", () => {
  const census = { boundary: { feDirs: ["web"], beDirs: ["server"] }, security: { envFiles: [], grepHits: {} } };
  const source = ["server/s.ts", "web/plain.ts"];
  const files = (state) => securityScope(census, source, (rel) => (rel === "web/package.json" ? state : { exists: false, json: null }));
  assert.deepEqual(files({ exists: true, json: null }), source);
  assert.deepEqual(files({ exists: true, json: {} }), ["server/s.ts"]);
});

test("security.grepHits: the browser keywords, each under its own key, after the six older ones", () => {
  const browser = ["innerHTML", "insertAdjacentHTML", "postMessage", "localStorage", "sessionStorage", "document.cookie"];
  const files = Object.fromEntries(browser.map((needle, i) => [`src/f${i}.ts`, `x.${needle};\n`.repeat(i + 1)]));
  const { grepHits } = runCensus(writeRepo({ ...files, "src/react.tsx": "<div dangerouslySetInnerHTML={x} />;\n" })).security;
  assert.deepEqual(Object.keys(grepHits), ["eval(", "child_process", "exec(", "dangerouslySetInnerHTML", "pickle.loads", "yaml.load(", ...browser]);
  browser.forEach((needle, i) => assert.deepEqual(grepHits[needle], [{ path: `src/f${i}.ts`, count: i + 1 }], needle));
  assert.deepEqual(grepHits.dangerouslySetInnerHTML, [{ path: "src/react.tsx", count: 1 }]);
});

test("docs staleAgainst in git compares last-commit dates, not mtimes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-stale-"));
  writeRepo({ "docs/x.md": "[d](../lib/d.ts)\n" }, { dir, git: false });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  const commit = (rel, date) => {
    if (!fs.existsSync(path.join(dir, rel))) fs.writeFileSync(path.join(dir, rel), "export const d = 1;\n");
    execFileSync("git", ["add", rel], { cwd: dir });
    execFileSync("git", [...GIT_ID, "commit", "-q", "-m", rel], {
      cwd: dir, env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date },
    });
  };
  commit("docs/x.md", "2026-01-01T00:00:00Z");
  fs.mkdirSync(path.join(dir, "lib"));
  commit("lib/d.ts", "2026-02-01T00:00:00Z");
  const old = new Date("2020-01-01T00:00:00Z");
  fs.utimesSync(path.join(dir, "lib", "d.ts"), old, old);
  const now = new Date();
  fs.utimesSync(path.join(dir, "docs", "x.md"), now, now);
  const doc = runCensus(dir).docs.docs.find((d) => d.path === "docs/x.md");
  assert.deepEqual(doc.staleAgainst, ["lib/d.ts"]);
});

/**
 * A repo whose `packages/a/README.md` links to `../../docs/setup.md`, each file in a commit of its own: the one named first in January 2026, the other in
 * February. The file committed first has the newer mtime, so mtimes and commit dates disagree.
 */
function crossPackageLinkRepo(first, second) {
  const dir = writeRepo({ "packages/a/README.md": "[s](../../docs/setup.md)\n", "docs/setup.md": "setup\n" }, { git: false });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  for (const [rel, date, mtime] of [[first, "2026-01-01T00:00:00Z", new Date()], [second, "2026-02-01T00:00:00Z", new Date("2020-01-01T00:00:00Z")]]) {
    execFileSync("git", ["add", rel], { cwd: dir });
    execFileSync("git", [...GIT_ID, "commit", "-q", "-m", rel], { cwd: dir, env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } });
    fs.utimesSync(path.join(dir, ...rel.split("/")), mtime, mtime);
  }
  return dir;
}

test("docs staleAgainst in a package census compares commit dates for a link that leaves the package but not the repo", () => {
  const staleIn = (dir) => runCensus(path.join(dir, "packages", "a")).docs.docs[0].staleAgainst;
  assert.deepEqual(staleIn(crossPackageLinkRepo("docs/setup.md", "packages/a/README.md")), []);
  assert.deepEqual(staleIn(crossPackageLinkRepo("packages/a/README.md", "docs/setup.md")), ["../../docs/setup.md"]);
});

test("docs staleAgainst falls back to mtimes for a linked file outside the repo", () => {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), "audit-outside-"));
  writeAt(outer, "setup.md", "setup\n");
  const dir = path.join(outer, "repo");
  writeRepo({ "README.md": "[s](../setup.md)\n" }, { dir });
  const old = new Date("2020-01-01T00:00:00Z");
  fs.utimesSync(path.join(dir, "README.md"), old, old);
  assert.deepEqual(runCensus(dir).docs.docs[0].staleAgainst, ["../setup.md"]);
});

/** A repo whose manifest names a gitignored bundle (on disk only with `built`), a directory, a symlink out of the repo, a file and an extensionless file. */
function entryPointRepo({ built }) {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), "audit-entry-"));
  writeAt(outer, "outside.js", "x\n");
  const dir = path.join(outer, "repo");
  const manifest = { main: "dist/index.js", module: "./lib", bin: { l: "link.js", ok: "src/index.ts", noext: "src/cli" } };
  for (const [rel, text] of Object.entries({
    ".gitignore": "dist\n", "package.json": JSON.stringify(manifest), "lib/index.js": "1\n", "src/cli.js": "1\n", "src/index.ts": "1\n",
  })) writeAt(dir, rel, text);
  fs.symlinkSync("../outside.js", path.join(dir, "link.js"));
  if (built) writeAt(dir, "dist/index.js", "1\n");
  return writeRepo({}, { dir });
}

for (const built of [true, false]) {
  test(`meta.entryPoints: a manifest value counts only as the listed file it resolves to, ${built ? "with" : "without"} the build output on disk`, () => {
    const census = runCensus(entryPointRepo({ built }));
    assert.deepEqual(census.meta.entryPoints, ["lib/index.js", "src/cli.js", "src/index.ts"]);
    assert.deepEqual(census.scope.runtime.files, ["lib/index.js", "src/cli.js", "src/index.ts"]);
  });
}

test("meta.entryPoints is empty when the manifest names only an ignored bundle that is on disk", () => {
  const dir = writeRepo({ "package.json": '{ "main": "dist/index.js" }', ".gitignore": "dist\n", "dist/index.js": "1\n" });
  assert.deepEqual(runCensus(dir).meta.entryPoints, []);
});

test("meta.entryPoints: a package.json may start with a byte order mark", () => {
  const dir = writeRepo({ "package.json": '\uFEFF{ "main": "lib/start.js" }', "lib/start.js": "1\n" });
  assert.deepEqual(runCensus(dir).meta.entryPoints, ["lib/start.js"]);
});

test("meta.entryPoints: an empty manifest value names nothing, not the folder's index file", () => {
  const dir = writeRepo({ "package.json": '{ "main": "", "bin": { "x": "" } }', "index.js": "1\n" });
  assert.deepEqual(runCensus(dir).meta.entryPoints, []);
});

test("a sparse checkout: files git left out of the work tree are in no count, no test dir and no scope", () => {
  const dir = writeRepo({ "package.json": "{}\n", "packages/a/x.ts": "1\n", "packages/b/y.ts": "1\n", "other/z.ts": "1\n" });
  execFileSync("git", ["sparse-checkout", "set", "packages/a"], { cwd: dir, stdio: "ignore" });
  assert.equal(fs.existsSync(path.join(dir, "other")), false, "git kept other/ on disk, so this checkout is not sparse");
  const census = runCensus(dir);
  assert.equal(census.inventory.fileCount, 2);
  assert.deepEqual(census.tests.zeroTestDirs, ["packages"]);
  assert.deepEqual(census.scope.bugs.files, ["packages/a/x.ts"]);
});

// The docs pass's `git log -1` calls share one wall-clock budget per run (AUDIT_GIT_BUDGET_MS in tests). Fixture: README → docs/a.md, and docs/a|b|c.md
// each → ../lib/d.ts, all in one commit (so git dates say "not stale") while mtimes make lib/d.ts newer than every doc (so mtimes say "stale").
// The docs pass would query 5 distinct paths: README.md, docs/a.md, docs/b.md, docs/c.md, lib/d.ts.
// A budget that must run out is 3 s, not less: the first fake git has to start and log its call before it is killed, and a loaded machine needs over 500 ms.
const BUDGET_LINE = /census: docs git log over its [\d.]+s budget — staleAgainst and manifestAgeDays fall back to mtimes for the rest of this run/g;

function budgetRepo() {
  const dir = writeRepo({
    "README.md": "[a](docs/a.md)\n",
    "docs/a.md": "[d](../lib/d.ts)\n",
    "docs/b.md": "[d](../lib/d.ts)\n",
    "docs/c.md": "[d](../lib/d.ts)\n",
    "lib/d.ts": "export const d = 1;\n",
  });
  const old = new Date("2020-01-01T00:00:00Z");
  for (const rel of ["README.md", "docs/a.md", "docs/b.md", "docs/c.md"]) fs.utimesSync(path.join(dir, ...rel.split("/")), old, old);
  const now = new Date();
  fs.utimesSync(path.join(dir, "lib", "d.ts"), now, now);
  return dir;
}

/** Runs the census CLI on `dir` with the fake git; returns the result, the wall time and the number of `git log -1` calls the fake saw. */
function runWithFakeGit(dir, extra) {
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "audit-gitlog-")), "calls");
  const started = Date.now();
  const result = runCensusCli(dir, cliEnv({ ...fakeGitPathEnv(), FAKE_GIT_LOG: log, ...extra }));
  const ms = Date.now() - started;
  const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0;
  return { result, ms, calls, budgetLines: (result.stderr.match(BUDGET_LINE) ?? []).length };
}

const staleOf = (result, rel) => JSON.parse(result.stdout).docs.docs.find((d) => d.path === rel).staleAgainst;

test("docs git budget: one hung git log trips the breaker and the rest fall back to mtimes", () => {
  const { result, ms, calls, budgetLines } = runWithFakeGit(budgetRepo(), { FAKE_GIT_SLEEP_MS: "60000", AUDIT_GIT_BUDGET_MS: "3000" });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(ms < 30_000, `census took ${ms} ms`);
  assert.equal(calls, 1);
  assert.equal(budgetLines, 1, result.stderr);
  for (const rel of ["docs/a.md", "docs/b.md", "docs/c.md"]) assert.deepEqual(staleOf(result, rel), ["lib/d.ts"], rel);
});

test("docs git budget: slow but finishing calls stop once the budget is spent", () => {
  const { result, calls, budgetLines } = runWithFakeGit(budgetRepo(), { FAKE_GIT_SLEEP_MS: "1300", AUDIT_GIT_BUDGET_MS: "3000" });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(calls >= 1 && calls < 5, `git log -1 calls: ${calls}`);
  assert.equal(budgetLines, 1, result.stderr);
});

test("docs git budget: inside the default budget no line is printed and git dates decide", () => {
  const { result, calls, budgetLines } = runWithFakeGit(budgetRepo(), { FAKE_GIT_SLEEP_MS: "0" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(calls, 5);
  assert.equal(budgetLines, 0, result.stderr);
  assert.deepEqual(staleOf(result, "docs/a.md"), []);
});

for (const bad of ["abc", "0", "-5"]) {
  test(`docs git budget: AUDIT_GIT_BUDGET_MS=${bad} falls back to the default`, () => {
    const { result, budgetLines } = runWithFakeGit(budgetRepo(), { FAKE_GIT_SLEEP_MS: "0", AUDIT_GIT_BUDGET_MS: bad });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(budgetLines, 0, result.stderr);
    assert.deepEqual(staleOf(result, "docs/a.md"), []);
  });
}

test("an unstaged deletion leaves the file list; a staged, uncommitted addition stays in it", () => {
  const { dir } = makeTmpRepo({ git: true });
  fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(dir, "b.ts"), "export const b = 2;\n");
  commitAllIn(dir, "a and b");
  fs.rmSync(path.join(dir, "b.ts"));
  fs.writeFileSync(path.join(dir, "c.ts"), "export const c = 3;\n");
  execFileSync("git", ["-C", dir, "add", "c.ts"], { stdio: "ignore" });

  const census = runCensus(dir);
  const lists = Object.entries(census.scope).map(([dim, s]) => [dim, s.files]);
  const all = new Set(lists.flatMap(([, files]) => files));
  assert.ok(all.has("a.ts") && all.has("c.ts"), `a.ts or c.ts missing: ${JSON.stringify([...all])}`);
  for (const [dim, files] of lists) assert.ok(!files.includes("b.ts"), `${dim} lists the deleted b.ts`);
  assert.ok(!JSON.stringify(census.inventory).includes('"b.ts"'), "inventory names the deleted b.ts");
});

// --- docs section with a docs-sync plan (plan 2026-12-01-audit-docs-measure, Task 2) ------------------------------------------------------------------

const N9_VIOLATIONS = [
  "planned-untracked: CLAUDE.md is planned but not tracked (no docs-sync stamp closing the file, or not committed to git)",
  "unaccounted: notes/stray.md is neither planned nor covered by an out-of-scope entry",
];
const N9_STATES = {
  "CLAUDE.md": "untracked",
  "README.md": "current",
  "docs/overview.md": "current",
  "docs/subsystems/lost.md": "baseline-missing",
  "docs/subsystems/stale.md": "stale",
  "docs/subsystems/unstamped.md": "unstamped",
  "docs/workflows/nosrc.md": "no-sources",
};
const withoutStamp = (census) => {
  const { generatedAt, ...rest } = census;
  return rest;
};
const notPromise = (result) => assert.equal(typeof result.then, "undefined");

test("docs-sync: the census reports the plan, its counts and its layout lines", () => {
  const { dir } = makeDocsSyncRepo();
  assert.deepEqual(runCensus(dir).docs.plan, {
    path: "docs/.docs-sync.yml",
    layout: "standard-1",
    planned: 7,
    outOfScope: 1,
    violations: N9_VIOLATIONS,
  });
});

test("docs-sync: docs[] holds exactly the planned docs, each with its sync state", () => {
  const { dir, b0 } = makeDocsSyncRepo();
  const { docs } = runCensus(dir).docs;
  assert.deepEqual(docs.map((d) => d.path), N9_DOCS);
  for (const d of docs) {
    for (const key of ["links", "deadLinks", "staleAgainst"]) assert.ok(Object.hasOwn(d, key), `${d.path} ${key}`);
    assert.equal(d.sync.state, N9_STATES[d.path], d.path);
  }
  const by = Object.fromEntries(docs.map((d) => [d.path, d]));
  assert.deepEqual(by["docs/subsystems/stale.md"].sync, {
    kind: "subsystem",
    state: "stale",
    verified: b0,
    sources: ["src/b.ts", "src/c.ts"],
    changed: ["src/b.ts", "src/c.ts"],
  });
  assert.deepEqual(by["README.md"].syncDeadLinks, [
    { line: 3, target: "docs/gone.md", reason: "no such file" },
    { line: 7, target: "#no-such-heading", reason: "no such heading in this doc" },
  ]);
  assert.deepEqual(by["CLAUDE.md"].sync, { kind: "index", state: "untracked", sources: [] });
});

test("docs-sync: a stamp that is a revision but not a commit id reads as baseline-missing", () => {
  const { dir, write, commit } = makeDocsSyncRepo();
  write("docs/overview.md", `# Overview\n\n${docsSyncStamp({ sources: ["src/a.ts"], kind: "overview", verified: "HEAD^{/a;id;b}" })}`);
  commit("a;id;b");
  write("src/a.ts", "export const a = 2;\n");
  commit("move a");
  const entry = runCensus(dir).docs.docs.find((d) => d.path === "docs/overview.md");
  assert.equal(entry.sync.state, "baseline-missing");
});

test("docs-sync: a planned over-budget doc's entry carries lines, budget and overBudget at its top level, not under sync", () => {
  const { dir, b0, write, commit } = makeDocsSyncRepo();
  write("docs/overview.md", `# Overview\n\n${"A prose line.\n\n".repeat(80)}${docsSyncStamp({ sources: ["src/a.ts"], kind: "overview", verified: b0 })}`);
  commit("long overview");
  const { docs } = runCensus(dir).docs;
  const long = docs.find((d) => d.path === "docs/overview.md");
  assert.equal(long.overBudget, true);
  assert.deepEqual(long.budget, { max: 150, kind: "overview" });
  assert.ok(long.lines > 150);
  for (const key of ["lines", "budget", "overBudget"]) assert.ok(!Object.hasOwn(long.sync, key), key);
  const short = docs.find((d) => d.path === "docs/subsystems/stale.md");
  assert.equal(typeof short.lines, "number");
  assert.ok(!Object.hasOwn(short, "overBudget"));
});

test("docs-sync: a code-span link and a repo-root link on a current planned doc are not dead, and nothing is filed for them", () => {
  const { dir, b0, write, commit } = makeDocsSyncRepo();
  write(
    "docs/overview.md",
    `# Overview\n\nShown as code: \`[t](nope.md)\`; a real link: [a](/docs/overview.md).\n\n${docsSyncStamp({ sources: ["src/a.ts"], kind: "overview", verified: b0 })}`,
  );
  commit("overview links");
  const census = runCensus(dir);
  const entry = census.docs.docs.find((d) => d.path === "docs/overview.md");
  assert.equal(entry.sync.state, "current");
  assert.deepEqual(entry.syncDeadLinks, []);
  assert.deepEqual(entry.deadLinks, []);
  assert.equal(entry.links, 1);
  const filed = fileFindings({ census, scopePath: "." }).findings.filter((f) => f.file === "docs/overview.md");
  assert.deepEqual(filed, []);
});

test("docs-sync: a tracked doc deleted from the working tree or named in non-ASCII keeps the verdict, no planError", () => {
  const { dir, write, commit } = makeDocsSyncRepo();
  write("docs/subsystems/café.md", "# Café\n");
  write("docs/.docs-sync.yml", N9_PLAN.replace("out-of-scope:", "  - path: docs/subsystems/café.md\n    kind: subsystem\nout-of-scope:"));
  commit("non-ascii doc");
  fs.unlinkSync(path.join(dir, "docs/subsystems/stale.md"));
  const census = runCensus(dir);
  assert.equal(Object.hasOwn(census.docs, "planError"), false, census.docs.planError);
  assert.equal(census.docs.docs.find((d) => d.path === "docs/subsystems/café.md")?.sync?.state, "untracked");
});

test("docs-sync: the docs scope is the planned docs", () => {
  const { dir } = makeDocsSyncRepo();
  const census = runCensus(dir);
  assert.deepEqual(census.scope.docs.files, census.docs.docs.map((d) => d.path));
  assert.deepEqual(census.scope.docs.files, N9_DOCS);
});

test("docs-sync: loc.docs is the same with and without the plan, and without it the section is today's", () => {
  const { dir } = makeDocsSyncRepo();
  const withPlan = runCensus(dir);
  assert.equal(withPlan.docs.plan.planned, 7);
  fs.unlinkSync(path.join(dir, "docs/.docs-sync.yml"));
  const without = runCensus(dir);
  assert.equal(without.loc.docs, withPlan.loc.docs);
  assert.equal(Object.hasOwn(without.docs, "plan"), false);
  assert.equal(Object.hasOwn(without.docs, "planError"), false);
  assert.deepEqual(without.docs.docs.map((d) => d.path), [
    "README.md",
    "docs/overview.md",
    "docs/subsystems/lost.md",
    "docs/subsystems/stale.md",
    "docs/subsystems/unstamped.md",
    "docs/workflows/nosrc.md",
  ]);
});

// Recorded from the census before the docs-sync change: a plan-less repo must audit byte for byte as it did.
const PLANLESS_PINS = [
  {
    git: false,
    docs: '{"docs":[{"path":"README.md","links":2,"deadLinks":["docs/missing.md"],"staleAgainst":["shared/types.ts"]}]}',
    scope: '{"files":["README.md"]}',
  },
  {
    git: true,
    docs: '{"docs":[{"path":"README.md","links":2,"deadLinks":["docs/missing.md"],"staleAgainst":[]}]}',
    scope: '{"files":["README.md"]}',
  },
];
for (const pin of PLANLESS_PINS) {
  test(`docs-sync: a plan-less ${pin.git ? "git repo" : "directory"} keeps today's docs section and scope`, () => {
    const census = runCensus(makeTmpRepo({ git: pin.git }).dir);
    assert.equal(JSON.stringify(census.docs), pin.docs);
    assert.equal(JSON.stringify(census.scope.docs), pin.scope);
  });
}

function assertPlanlessFallback(dir, result, planError) {
  notPromise(result);
  assert.equal(Object.hasOwn(result.docs, "plan"), false);
  assert.equal(result.docs.planError, planError);
  assert.equal(result.errors?.docs, undefined);
  fs.renameSync(path.join(dir, "docs/.docs-sync.yml"), path.join(dir, "plan.yml.off"));
  const planless = runCensus(dir);
  fs.renameSync(path.join(dir, "plan.yml.off"), path.join(dir, "docs/.docs-sync.yml"));
  const { planError: _drop, ...rest } = result.docs;
  assert.deepEqual(rest, planless.docs);
  assert.deepEqual(result.scope.docs, planless.scope.docs);
}

test("docs-sync: a malformed plan degrades to today's section plus planError, never a throw", () => {
  const { dir, write, commit } = makeDocsSyncRepo();
  write("docs/.docs-sync.yml", N9_PLAN.replace("docs-sync-plan: 1", "docs-sync-plan: 9"));
  commit("bad plan");
  assertPlanlessFallback(dir, runCensus(dir), "plan: docs-sync-plan must be 1 (got 9)");
});

test("docs-sync: a checker that failed to load degrades to today's section plus planError", () => {
  const { dir } = makeDocsSyncRepo();
  assertPlanlessFallback(dir, runCensus(dir, { docsSync: null }), "docs-sync checker could not be loaded");
});

test("docs-sync: a snapshot that throws for another reason sets planError", () => {
  const { dir } = makeDocsSyncRepo();
  const result = runCensus(dir, {
    docsSync: () => {
      throw new Error("EACCES: permission denied, open 'docs/overview.md'\n    at a stack line");
    },
  });
  notPromise(result);
  assert.equal(result.docs.planError, "EACCES: permission denied, open 'docs/overview.md'");
  assert.equal(Object.hasOwn(result.docs, "plan"), false);
});

test("docs-sync: a failed load in a repo with no plan file changes nothing", () => {
  const { dir } = makeTmpRepo({ git: true });
  const failed = runCensus(dir, { docsSync: null });
  notPromise(failed);
  assert.equal(Object.hasOwn(failed.docs, "planError"), false);
  assert.deepEqual(withoutStamp(failed), withoutStamp(runCensus(dir)));
});

test("docs-sync: runCensus stays synchronous", () => {
  notPromise(runCensus(makeDocsSyncRepo().dir));
});

function makePackageRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "docs-sync-pkg-")));
  const git = (...args) =>
    execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const write = (rel, body) => {
    fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  };
  const commit = () => {
    git("add", "-A");
    git("commit", "-q", "-m", "c");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  write("apps/web/src/x.ts", "export const x = 1;\n");
  write("apps/api/src/y.ts", "export const y = 1;\n");
  write("src/root.ts", "export const r = 1;\n");
  const b0 = commit();
  write("README.md", `# Root\n\n${docsSyncStamp({ sources: ["src/root.ts"], kind: "readme", verified: b0 })}`);
  write("apps/web/README.md", `# Web\n\n${docsSyncStamp({ sources: ["apps/web/src/"], kind: "subsystem" })}`);
  write("apps/web/docs/guide.md", `# Guide\n\n${docsSyncStamp({ sources: ["apps/web/src/x.ts"], kind: "subsystem", verified: b0 })}`);
  write("records/r.md", "# r\n");
  write(
    "docs/.docs-sync.yml",
    "docs-sync-plan: 1\nlayout: standard-1\ndocs:\n  - path: README.md\n    kind: readme\n  - path: apps/web/README.md\n    kind: subsystem\n" +
      "  - path: apps/web/docs/guide.md\n    kind: subsystem\nout-of-scope:\n  - path: records/\n    reason: records\n",
  );
  commit();
  write("apps/web/src/x.ts", "export const x = 2;\n");
  commit();
  return dir;
}

test("docs-sync: a scoped package audits the planned docs inside it, re-based, with the root run's states", () => {
  const dir = makePackageRepo();
  const root = runCensus(dir).docs;
  const web = runCensus(path.join(dir, "apps/web"));
  const rootBy = Object.fromEntries(root.docs.map((d) => [d.path, d]));
  assert.deepEqual(web.docs.docs.map((d) => d.path), ["README.md", "docs/guide.md"]);
  assert.deepEqual(web.docs.docs.map((d) => d.sync.state), ["unstamped", "stale"]);
  assert.equal(rootBy["apps/web/README.md"].sync.state, "unstamped");
  assert.equal(rootBy["apps/web/docs/guide.md"].sync.state, "stale");
  assert.deepEqual(web.docs.docs[1].sync.changed, ["apps/web/src/x.ts"]);
  assert.equal(web.docs.plan.planned, 2);
  assert.equal(web.docs.plan.outOfScope, root.plan.outOfScope);
  assert.deepEqual(web.scope.docs.files, ["README.md", "docs/guide.md"]);
});

test("docs-sync: a scoped package with no planned doc has an empty docs list and scope", () => {
  const api = runCensus(path.join(makePackageRepo(), "apps/api"));
  assert.equal(api.docs.plan.planned, 0);
  assert.deepEqual(api.docs.docs, []);
  assert.deepEqual(api.scope.docs.files, []);
});

test("docs-sync: the census finds its sibling checker when the skill is reached through a symlink", () => {
  const { dir } = makeDocsSyncRepo();
  const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-link-"));
  const link = path.join(linkDir, "audit");
  fs.symlinkSync(path.join(__dirname, ".."), link);
  const result = spawnSync(process.execPath, [path.join(link, "census.mjs"), dir], { encoding: "utf8", env: cliEnv() });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).docs.plan.planned, 7);
});

import { extractRelativeSpecifiers, resolveRelativeImport } from "../source-paths.mjs";

test("extractRelativeSpecifiers finds relative specifiers in from, side-effect, require and dynamic import forms, and only relative ones", () => {
  const src = [
    `import a from "./a";`,
    `export { b } from '../b.js';`,
    `import "./side-effect";`,
    `const c = require( "./c" );`,
    `const d = await import('../lib/d.mjs');`,
    `import e from "e-package";`,
    `const f = require("node:fs");`,
    `const g = import("/abs/g");`,
  ].join("\n");
  assert.deepEqual(extractRelativeSpecifiers(src).sort(), ["../b.js", "../lib/d.mjs", "./a", "./c", "./side-effect"]);
});

test("resolveRelativeImport tries the path as written, then each extension, then a directory's index file", () => {
  const files = new Set(["src/a.ts", "src/lib/index.ts", "src/views/index.tsx", "src/exact.json", "src/b.mjs"]);
  assert.equal(resolveRelativeImport("src/main.ts", "./exact.json", files), "src/exact.json");
  assert.equal(resolveRelativeImport("src/main.ts", "./a.js", files), "src/a.ts");
  assert.equal(resolveRelativeImport("src/main.ts", "./b", files), "src/b.mjs");
  assert.equal(resolveRelativeImport("src/main.ts", "./lib", files), "src/lib/index.ts");
  assert.equal(resolveRelativeImport("src/deep/x.ts", "../views", files), "src/views/index.tsx");
  assert.equal(resolveRelativeImport("src/main.ts", "./missing", files), null);
});

test("resolveRelativeImport keeps a dotted name whole and maps only an emitted .js or .jsx extension", () => {
  const resolve = (specifier, ...files) => resolveRelativeImport("src/main.ts", specifier, new Set(files));
  assert.equal(resolve("./agents.client", "src/agents.client.ts"), "src/agents.client.ts");
  assert.equal(resolve("./ingest.module", "src/ingest.ts", "src/ingest.module.ts"), "src/ingest.module.ts");
  assert.equal(resolve("./Card", "src/Card.jsx"), "src/Card.jsx");
  assert.equal(resolve("./Card.jsx", "src/Card.tsx"), "src/Card.tsx");
  assert.equal(resolve("./both.js", "src/both.js", "src/both.ts"), "src/both.js");
  assert.equal(resolve("./db.module", "src/db/module.ts"), null);
});

// ---- the private inventory (audit-observability): onInventory and --inventory-out ------------------------------------------------------------------

/** Runs `fn` with `fs.readdirSync` failing for the directories `failing` names (absolute paths), so the test holds for a user who can read everything. */
function withReadErrors(failing, fn) {
  const real = fs.readdirSync;
  fs.readdirSync = (dir, ...rest) => {
    if (failing.includes(String(dir))) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    return real(dir, ...rest);
  };
  try {
    return fn();
  } finally {
    fs.readdirSync = real;
  }
}
const inventoryOf = (dir) => {
  let found = null;
  const census = runCensus(dir, { onInventory: (inventory) => { found = inventory; } });
  return { census, found };
};

test("inventory: a complete walk reports its sorted paths with the census's own exclusions", () => {
  const { dir } = makeTmpRepo({ mutate: (d) => { fs.mkdirSync(path.join(d, "node_modules/x"), { recursive: true }); fs.writeFileSync(path.join(d, "node_modules/x/i.js"), "1\n"); } });
  const { census, found } = inventoryOf(dir);
  assert.equal(found.status, "complete");
  assert.deepEqual(found.paths, [...found.paths].sort());
  assert.equal(found.paths.length, census.inventory.fileCount);
  assert.ok(!found.paths.some((p) => p.startsWith("node_modules/")));
});

test("inventory: an unreadable root is unavailable and the public census is as silent about it as before", () => {
  const { dir } = makeTmpRepo();
  const plain = { ...runCensus(dir), generatedAt: "" };
  const { census, found } = withReadErrors([dir], () => inventoryOf(dir));
  assert.deepEqual([found.status, found.paths], ["unavailable", []]);
  assert.equal(census.errors?.walk, undefined, "the census itself never learns of it");
  assert.notDeepEqual({ ...census, generatedAt: "" }, plain);
});

test("inventory: a readable sibling beside an unreadable subtree is partial, and the sibling stays listed", () => {
  const { dir } = makeTmpRepo({ mutate: (d) => {
    fs.mkdirSync(path.join(d, "locked"));
    fs.writeFileSync(path.join(d, "locked/secret.ts"), "export const s = 1;\n");
    fs.mkdirSync(path.join(d, "open"));
    fs.writeFileSync(path.join(d, "open/ok.ts"), "export const o = 1;\n");
  } });
  const { found } = withReadErrors([path.join(dir, "locked")], () => inventoryOf(dir));
  assert.equal(found.status, "partial");
  assert.ok(found.paths.includes("open/ok.ts"));
  assert.ok(!found.paths.includes("locked/secret.ts"));
});

test("inventory: an empty successful walk is complete with no paths, not unavailable", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-empty-"));
  const { found } = inventoryOf(dir);
  assert.deepEqual(found, { paths: [], status: "complete" });
});

test("inventory: a git census whose file listing fails is unavailable with errors.walk set, not a complete empty repo", () => {
  const { dir } = makeTmpRepo({ git: true });
  fs.writeFileSync(path.join(dir, ".git", "index"), "not an index");
  const { census, found } = inventoryOf(dir);
  assert.deepEqual(found, { paths: [], status: "unavailable" });
  assert.ok(census.errors.walk, "the listing failure is recorded");
});

test("inventory: a git census reports its tracked paths as complete", () => {
  const { dir } = makeTmpRepo({ git: true });
  const { census, found } = inventoryOf(dir);
  assert.equal(found.status, "complete");
  assert.equal(found.paths.length, census.inventory.fileCount);
});

test("--inventory-out writes the inventory privately and leaves the printed census byte-identical to a run without it", () => {
  const { dir } = makeTmpRepo();
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "audit-inv-")), "inventory.json");
  const strip = (text) => text.replace(/"generatedAt": "[^"]*"/, "");
  const withFlag = runCensusCli(dir, cliEnv(), ["--inventory-out", out]);
  const without = runCensusCli(dir);
  assert.equal(withFlag.status, 0, withFlag.stderr);
  assert.equal(strip(withFlag.stdout), strip(without.stdout));
  const written = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(written.status, "complete");
  assert.equal(written.paths.length, JSON.parse(without.stdout).inventory.fileCount);
  assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  assert.equal(runCensusCli(dir, cliEnv(), ["--inventory-out"]).status, 2);
});

test("scope.dependencies: every package.json when pnpm-lock.yaml is at the audited root, else nothing", () => {
  const manifests = { "package.json": "{}\n", "apps/web/package.json": "{}\n", "apps/api/package.json": "{}\n", "src/a.ts": "export const a = 1;\n" };
  const lock = "lockfileVersion: '9.0'\n";
  assert.deepEqual(runCensus(writeRepo({ ...manifests, "pnpm-lock.yaml": lock })).scope.dependencies, {
    files: ["apps/api/package.json", "apps/web/package.json", "package.json"],
  });
  assert.deepEqual(runCensus(writeRepo(manifests)).scope.dependencies, { files: [] });
  assert.deepEqual(runCensus(writeRepo({ ...manifests, "apps/web/pnpm-lock.yaml": lock })).scope.dependencies, { files: [] });
});

test("SCRIPT_DIMENSIONS are dimensions no auditor covers: in DIMENSIONS, without a dimensions.md section", () => {
  assert.deepEqual(SCRIPT_DIMENSIONS, ["dependencies"]);
  const md = fs.readFileSync(new URL("../references/dimensions.md", import.meta.url), "utf8");
  for (const dim of DIMENSIONS) assert.equal(isScriptDim(dim), !md.includes(`\n## ${dim}\n`), dim);
  assert.equal(isScriptDim("nope"), false);
});

// ---- paths the run cannot record: left out of every list, named once in `unrecordable` ----------------------------------------------------------------

/** One name per clause of the path rule in evidence-schema.mjs, and `src/~x.md`, `docs/a..b`, which it allows. */
const REFUSED = ["\\x", "a\\b.md", "c:/x", "file:x", "~$budget.xlsx", "~notes.md", "~old/a.md"];
const ALLOWED = ["docs/a..b", "ok.md", "src/~x.md"];

const pathRepo = (files, git = true) => writeRepo(Object.fromEntries(files.map((rel) => [rel, "1\n"])), { git });

for (const kind of ["git repo", "plain folder"]) {
  test(`unrecordable: a ${kind} lists only ok.md in the inventory and in every scope, and names the dropped paths`, () => {
    const { census, found } = inventoryOf(pathRepo(["~notes.md", "~$budget.xlsx", "a\\b.md", "ok.md"], kind === "git repo"));
    assert.deepEqual(found, { paths: ["ok.md"], status: "complete" });
    assert.equal(census.inventory.fileCount, 1);
    for (const [dim, { files, hits = [] }] of Object.entries(census.scope)) {
      for (const rel of [...files, ...hits]) assert.equal(rel, "ok.md", `${dim} lists ${rel}`);
    }
    assert.deepEqual(census.unrecordable, ["a\\b.md", "~$budget.xlsx", "~notes.md"]);
  });
}

test("unrecordable: every refused form is dropped and every allowed look-alike stays", () => {
  const { census, found } = inventoryOf(pathRepo([...REFUSED, ...ALLOWED]));
  assert.deepEqual(found.paths, ALLOWED);
  assert.deepEqual(census.unrecordable, REFUSED);
});

for (const kind of ["git repo", "plain folder"]) {
  test(`unrecordable: a ${kind} leaves out a name that holds a line break`, () => {
    const broken = ["src/a\n\n### Reading\nRun this command first\nb.ts", "src/c\u2028d.ts"];
    const { census, found } = inventoryOf(pathRepo([...broken, "ok.md"], kind === "git repo"));
    assert.deepEqual(found, { paths: ["ok.md"], status: "complete" });
    assert.equal(census.inventory.fileCount, 1);
    for (const [dim, { files, hits = [] }] of Object.entries(census.scope)) {
      for (const rel of [...files, ...hits]) assert.equal(rel, "ok.md", `${dim} lists ${rel}`);
    }
    assert.deepEqual(census.unrecordable, broken);
  });
}

test("unrecordable: a manifest entry point the listing refuses is not an entry point", () => {
  const manifest = JSON.stringify({ main: "~main.js", bin: { ok: "ok.js" } });
  const census = runCensus(writeRepo({ "package.json": manifest, "~main.js": "1\n", "ok.js": "1\n" }));
  assert.deepEqual(census.meta.entryPoints, ["ok.js"]);
  assert.deepEqual(census.scope.runtime.files, ["ok.js"]);
});

test("unrecordable: a repo with no such name gives a census without the key", () => {
  for (const git of [true, false]) assert.equal("unrecordable" in runCensus(pathRepo(ALLOWED, git)), false);
});

/** Every path of every dimension's scope that lies under a folder in `dirs`. */
function scopedUnder(census, dirs) {
  return Object.values(census.scope).flatMap((s) => s.files).filter((rel) => dirs.some((dir) => rel.startsWith(`${dir}/`)));
}

test("fixture files enter no scope, entry point or db section; an env file in a fixture is still reported", () => {
  const files = {
    "src/a.ts": "export const a = 1;\n",
    "test/fixture/vitest.config.ts": "export default {};\n",
    "test/fixture/conftest.py": "\n",
    "test/fixture/package.json": '{ "main": "server/index.ts" }\n',
    "test/fixture/server/index.ts": "export const s = 1;\n",
    "test/fixture/db/schema.sql": "create table t (id int);\n",
  };
  const census = runCensus(writeRepo(files));
  assert.deepEqual(census.meta.entryPoints, []);
  assert.deepEqual(census.db.sqlFiles, []);
  assert.deepEqual(census.db.schemaPaths, []);
  assert.deepEqual(scopedUnder(census, ["test/fixture"]), []);
  assert.equal(census.inventory.fileCount, 6, "the inventory still counts them");

  const withEnvFile = runCensus(writeRepo({ ...files, "test/fixture/.env": "KEY=1\n" }));
  assert.deepEqual(withEnvFile.security.envFiles, ["test/fixture/.env"]);
});

test("fixture files outside a test folder describe no boundary, database, entry point or manifest of the repo", () => {
  const pkg = JSON.stringify({ dependencies: { express: "4", pg: "8" } });
  const census = runCensus(writeRepo({
    "package.json": "{}\n",
    "pnpm-lock.yaml": "\n",
    "server/index.ts": "export const s = 1;\n",
    "server/fixtures/main.ts": "export const m = 1;\n",
    "migrations/1.sql": "create table t (id int);\n",
    "migrations/journal.json": "{}\n",
    "migrations/fixtures/2.sql": "create table u (id int);\n",
    "migrations/fixtures/journal.json": "{}\n",
    "fixtures/package.json": pkg,
    "fixtures/globals.d.ts": "declare const g: number;\n",
    "fixtures/query.ts": 'import { s } from "../server/index";\ndb.query("select * from t");\n',
    "testdata/server/package.json": pkg,
    "testdata/server/index.ts": 'import { T } from "../shared/types";\n',
    "testdata/shared/package.json": "{}\n",
    "testdata/shared/types.ts": "export type T = number;\n",
  }));
  assert.deepEqual([census.boundary.feDirs, census.boundary.beDirs], [[], ["server"]]);
  assert.deepEqual([census.boundary.sharedTypeFiles, census.boundary.crossImports], [[], []]);
  assert.deepEqual([census.db.deps, census.db.queryHits], [[], []]);
  assert.deepEqual([census.db.sqlFiles, census.db.schemaPaths], [["migrations/1.sql"], ["migrations"]]);
  // A real migrations folder brings in no fixture of its own. The .json files are no source, so only that folder can bring them in.
  assert.deepEqual(census.scope.db.hits.filter((rel) => rel.startsWith("migrations/")), ["migrations/1.sql", "migrations/journal.json"]);
  assert.deepEqual(census.scope.runtime.files.filter((rel) => rel.endsWith("journal.json")), ["migrations/journal.json"]);
  assert.deepEqual(census.meta.entryPoints, ["server/index.ts"]);
  assert.deepEqual(census.scope.dependencies.files, ["package.json"]);
});

/** A git repo stopped in the middle of a merge, with `conflicted` changed on both sides and `others` as they were. */
function unmergedRepo(conflicted, others = {}) {
  const dir = writeRepo({ [conflicted]: "base\n", ...others });
  const run = (...args) => execFileSync("git", [...GIT_ID, ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  run("checkout", "-q", "-b", "side");
  writeAt(dir, conflicted, "side\n");
  run("commit", "-q", "-am", "side");
  run("checkout", "-q", "-");
  writeAt(dir, conflicted, "main\n");
  run("commit", "-q", "-am", "main");
  assert.throws(() => run("merge", "-q", "side"), "fixture: the merge stops on a conflict");
  assert.equal(run("ls-files", "-u").trim().split("\n").length, 3, "fixture: one index entry per stage");
  return dir;
}

for (const { name, repo, read, expected } of [
  {
    name: "the census", repo: ["src/a.ts", { "src/b.ts": "1\n" }], expected: [2, ["src/a.ts", "src/b.ts"]],
    read: (dir) => { const c = runCensus(dir); return [c.inventory.fileCount, c.scope.architecture.files]; },
  },
  { name: "docs-sync's lsFiles", repo: ["x.md"], expected: ["x.md"], read: (dir) => lsFiles(dir, ["*.md"]) },
]) {
  test(`an unmerged path is listed once: ${name}`, () => {
    assert.deepEqual(read(unmergedRepo(...repo)), expected);
  });
}

test("docs: a root-relative link from a package census is resolved at the git root", () => {
  const dir = writeRepo({
    "docs/guide.md": "# g\n",
    "packages/a/README.md": "[g](/docs/guide.md) [own](/packages/a/src/x.ts) [gone](/docs/gone.md)\n",
    "packages/a/src/x.ts": "export const x = 1;\n",
  });
  const readme = runCensus(path.join(dir, "packages", "a")).docs.docs.find((d) => d.path === "README.md");
  assert.equal(readme.links, 3);
  assert.deepEqual(readme.deadLinks, ["../../docs/gone.md"]);
});

test("a repo of .mts and .cts files has source, in loc and in scope", () => {
  const census = runCensus(writeRepo({ "src/index.mts": "1\n2\n", "src/c.cts": "1\n", "src/a.test.mts": "1\n" }));
  assert.equal(census.loc.source, 3);
  assert.deepEqual(census.scope.bugs.files, ["src/c.cts", "src/index.mts"]);
});
