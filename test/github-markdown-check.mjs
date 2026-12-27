#!/usr/bin/env node
// Ask GitHub again: does each case of skills/docs-sync/tools/test/github-cases.mjs still hold what GitHub's renderer gives? Run by hand, never by CI, because
// it needs the network and a login:
//
//   node test/github-markdown-check.mjs
//
// It sends every case to `gh api markdown`, which stores nothing, and prints each recorded value that is not GitHub's answer, with that answer. This is also
// how a new case gets its values. Exit 0 when all agree, 1 when one differs, 3 when GitHub could not be asked: no `gh`, no login, or a failed call.
import { execFile, spawnSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";

import { GITHUB_CASES } from "../skills/docs-sync/tools/test/github-cases.mjs";

const AT_ONCE = 8;
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };

function render(markdown) {
  return new Promise((resolve, reject) => {
    const child = execFile("gh", ["api", "markdown", "-f", "mode=markdown", "-F", "text=@-"], (err, stdout, stderr) => {
      if (err) reject(new Error(stderr.trim() || err.message));
      else resolve(stdout);
    });
    child.stdin.on("error", () => {}); // the call's own error says more than a closed pipe
    child.stdin.end(markdown);
  });
}

const decode = (value) => value.replace(/&(amp|lt|gt|quot|#39);/g, (_, name) => ENTITIES[name]);

function decodePercent(target) {
  try {
    return decodeURIComponent(target);
  } catch {
    return target;
  }
}

/** The start tags in GitHub's HTML, which is well formed: `{ name, attributes }`, the values decoded. */
function* tagsOf(html) {
  for (const [, name, source] of html.matchAll(/<([a-z][\w-]*)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*\/?>/g)) {
    yield { name, attributes: Object.fromEntries([...source.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(([, key, value = ""]) => [key, decode(value)])) };
  }
}

/** What a case records, read off GitHub's HTML. It puts `user-content-` before each id and name, and gives a heading an `<a class="anchor">`. */
function valuesOf(html) {
  const links = new Set();
  const slugs = [];
  const ids = new Set();
  for (const { name, attributes } of tagsOf(html)) {
    if (attributes.class === "anchor") {
      slugs.push(decodePercent(attributes.href.slice(1)));
      continue;
    }
    for (const anchor of [attributes.id, attributes.name]) {
      const own = /^user-content-(?!fn-|fnref-)(.+)/.exec(anchor ?? ""); // `fn-` and `fnref-` are the footnotes' own
      if (own) ids.add(own[1]);
    }
    const targets = [name === "a" && attributes.href, name === "img" && attributes.src];
    if (name === "source") targets.push(...(attributes.srcset ?? "").split(",").map((candidate) => candidate.trim().split(/\s/)[0]));
    for (const target of targets) if (target && !/^(?:#|\/\/|[a-z][a-z\d+.-]*:)/i.test(target)) links.add(decodePercent(target));
  }
  return { links: [...links], slugs, ids: [...ids] };
}

/** `[field, recorded, GitHub's]` for each value of the case that is not GitHub's. */
function differences(recorded, html) {
  const actual = valuesOf(html);
  const expected = { links: recorded.links, slugs: recorded.slugs, ids: recorded.ids ?? (recorded.slugs && []) };
  const comparable = (field, value) => (field === "slugs" ? value : [...value].sort());
  return Object.keys(expected)
    .filter((field) => expected[field] && !isDeepStrictEqual(comparable(field, expected[field]), comparable(field, actual[field])))
    .map((field) => [field, expected[field], actual[field]]);
}

// Only the exit code is read: the token itself is dropped.
const login = spawnSync("gh", ["auth", "token"], { stdio: "ignore" });
if (login.error || login.status !== 0) {
  console.error(login.error ? "gh is not installed" : "gh is not logged in: run `gh auth login`");
  process.exit(3);
}

let differ = 0;
for (let i = 0; i < GITHUB_CASES.length; i += AT_ONCE) {
  const batch = GITHUB_CASES.slice(i, i + AT_ONCE);
  let answers;
  try {
    answers = await Promise.all(batch.map(({ markdown }) => render(markdown)));
  } catch (err) {
    console.error(`GitHub could not be asked: ${err.message}`);
    process.exit(3);
  }
  batch.forEach((recorded, k) => {
    const found = differences(recorded, answers[k]);
    if (found.length > 0) differ++;
    for (const [field, was, is] of found) console.log(`${recorded.name}: ${field}\n  recorded ${JSON.stringify(was)}\n  GitHub   ${JSON.stringify(is)}`);
  });
}
console.log(`${GITHUB_CASES.length} cases, ${differ} not as GitHub answers`);
process.exitCode = differ > 0 ? 1 : 0;
