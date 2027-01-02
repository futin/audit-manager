#!/usr/bin/env node
// docs-sync provenance checker. Lives with the skill; nothing is installed into
// the repos it checks.
//
//   node "$CLAUDE_SKILL_DIR/tools/provenance.mjs" [--repo <path>]
//   node "$CLAUDE_SKILL_DIR/tools/provenance.mjs" --stamp <doc> [--repo <path>]

import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { writeThrough } from '../../audit/atomic-write.mjs'
import { isCommitId } from '../../audit/git.mjs'
import { relativeInside } from '../../audit/path-inside.mjs'
import { readRepoFile } from '../../audit/repo-file.mjs'
import { blockLines, parseLinks, renderInline, resolveLinkTarget } from './md-links.mjs'

const FENCE = /^---\n([\s\S]*?)\n---\n/

// Every reader parses line-ending-agnostically: a doc checked out with core.autocrlf=true ends each line in \r\n, which the stamp grammar's `[ \t]*$`
// anchors and FENCE would otherwise never match. The writers hand a CRLF doc back all-CRLF, so a write never leaves it with mixed endings.
const toLf = (text) => text.replace(/\r\n/g, '\n')
const inEolOf = (source, out) => (source.includes('\r\n') ? out.replace(/\r?\n/g, '\r\n') : out)

// The one place the standard layout is defined. Renaming a directory here is a
// new layout id — every plan file records the id it was written against.
export const LAYOUT = {
  id: 'standard-1',
  dirs: { subsystem: 'docs/subsystems/', workflow: 'docs/workflows/' },
  fixed: { overview: 'docs/overview.md', readme: 'README.md' },
  indexPaths: ['CLAUDE.md', '.claude/CLAUDE.md', 'AGENTS.md'],
  unique: ['overview', 'readme', 'index'],
}
export const KINDS = ['overview', 'subsystem', 'workflow', 'index', 'readme']
// Prose-line caps per doc kind; index (and a kindless doc) has none. A doc over its cap is over budget; a plan entry can raise its own with a reason.
export const BUDGETS = Object.freeze({ overview: 150, workflow: 200, subsystem: 300, readme: 300 })
// Every layout id this tool implements. `as-is` is for a repo that keeps its own docs structure: the plan lists the docs where they already are, a kind is
// optional (when given it must be one of KINDS), and placement, kind and the `unaccounted` sweep are off — plan <-> tree membership stays on.
export const LAYOUTS = [LAYOUT.id, 'as-is']
// Markdown files the `unaccounted` sweep never asks about, matched by basename in
// any directory and any case. A DESIGN.md is a visual-language spec that design
// work owns — nobody reconciles it against a source diff — so making every repo
// that carries one (often at `.claude/DESIGN.md`) write an out-of-scope entry for
// it was pure ceremony. A plan can still list one; this only drops the complaint.
export const IGNORED_BASENAMES = ['design.md']
// Directories the same sweep skips, matched as a path segment at any depth. What
// lives under `.claude/` — rules, agents, skills, design specs — is instruction to
// the agent working on the codebase, not documentation of it, so it never belongs
// in the plan. A planned doc there (an index at `.claude/CLAUDE.md`) is still held
// to the plan; only the unaccounted complaint is dropped.
export const IGNORED_DIRS = ['.claude']
export const PLAN_PATH = 'docs/.docs-sync.yml'
export const OVERLAP_THRESHOLD = 0.5

// ---------------------------------------------------------------------------
// The stamp. Canonically an HTML comment as the LAST block of the doc:
//
//   <!-- docs-sync:
//     sources:
//       - server/lib/chat.ts
//     kind: subsystem
//     verified: 8326b88
//   -->
//
// A comment because every markdown renderer hides it — GitHub renders leading
// YAML frontmatter as a table, so the old shape put provenance plumbing at the
// top of the rendered page. Last-in-the-file because the reader came for the
// prose, and because anchoring the block to the tail means an example stamp
// quoted inside a doc can never be mistaken for that doc's own.
//
// Frontmatter stamps are the legacy shape. They are still read, so a repo
// stamped by an older skill keeps working unchanged, and both --stamp and
// --migrate convert one when they touch the doc.

// Body grammar, shared by both wrappers: `sources:` with `- item` lines, plus
// `kind:` and `verified:`. Indentation is required — a dedented line ends the
// block, which is what stops a frontmatter sibling key from being read as ours.
// `kind:` and `verified:` are one word; a source is a path, so it is read by sourceOf.
function parseBody(lines) {
  const meta = { sources: [], verified: null }
  let inSources = false
  for (const line of lines) {
    if (line.trim() === '') continue
    if (!/^\s/.test(line)) break // dedent — a sibling key, the block is over
    if (/^\s+sources:\s*$/.test(line)) {
      inSources = true
      continue
    }
    const verified = /^\s+verified:\s*([^\s#]+)/.exec(line)
    if (verified) {
      inSources = false
      meta.verified = verified[1]
      continue
    }
    const kind = /^\s+kind:\s*([^\s#]+)/.exec(line)
    if (kind) {
      inSources = false
      // Only set when present: docs without a kind keep the legacy meta shape.
      meta.kind = kind[1]
      continue
    }
    const source = inSources ? sourceOf(line) : null
    if (source) meta.sources.push(source)
  }
  return meta
}

// The path of a `- item` line: the rest of the line, trimmed, spaces inside it kept. As in YAML, a `#` starts a comment only at the start of the item or after
// whitespace, so `src/c#/a.cs` is a path. Null when the line is no item, '' when it holds only a comment. In steps, because one regex with a lazy path and an
// optional comment tail is quadratic on a long run of spaces, and the stamp comes from a checkout nobody vouches for.
function sourceOf(line) {
  const marker = /^\s+-\s+/.exec(line)
  if (!marker) return null
  const item = line.slice(marker[0].length)
  const comment = item.search(/(?:^|\s)#/)
  return (comment < 0 ? item : item.slice(0, comment)).trim()
}

// Line-based rather than one regex, so the tail anchoring is legible: the stamp
// closes the file, nothing but blank lines may follow it, and the scan back to
// the opener stops at any other comment boundary instead of swallowing it.
export function findStamp(text) {
  const lines = toLf(text).split('\n')
  let close = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim() === '') continue
    if (/^[ \t]*-->[ \t]*$/.test(lines[i])) close = i
    break // the last real line either closes a comment or the doc is unstamped
  }
  if (close === -1) return null
  for (let i = close - 1; i >= 0; i--) {
    if (/^<!--[ \t]*docs-sync:[ \t]*$/.test(lines[i])) return { lines, open: i, close }
    if (lines[i].includes('<!--') || lines[i].includes('-->')) return null
  }
  return null
}

export function renderStamp(meta) {
  const out = ['<!-- docs-sync:', '  sources:']
  for (const s of meta.sources) out.push(`    - ${s}`)
  if (meta.kind) out.push(`  kind: ${meta.kind}`)
  if (meta.verified) out.push(`  verified: ${meta.verified}`)
  out.push('-->')
  return out.join('\n') + '\n'
}

// Physical lines of prose: everything before the closing stamp's opener, or after a legacy frontmatter's closing fence, or all of an unstamped doc.
// findStamp is tail-anchored, so a stamp quoted in the body never ends the count early. A trailing newline is not a line.
export function proseLines(source) {
  const text = toLf(source)
  const block = findStamp(text)
  if (block) return block.open
  let body = text
  if (parseFrontmatterStamp(text)) body = text.slice(FENCE.exec(text)[0].length)
  if (body === '') return 0
  return body.split('\n').length - (body.endsWith('\n') ? 1 : 0)
}

// The budget in force for one doc, or null when it has none. The kind is the plan's; a doc the plan leaves kindless (or does not list) falls back to its
// stamp's kind only under `as-is`. An explicit plan budget replaces the kind's cap (and may exempt an index doc).
export function budgetOf(planEntry, stampKind, layout) {
  const kind = planEntry?.kind ?? (layout === 'as-is' ? stampKind : undefined)
  const explicit = planEntry?.budget !== undefined
  if (!explicit && !(kind in BUDGETS)) return null
  const out = { max: explicit ? planEntry.budget : BUDGETS[kind] }
  if (kind !== undefined) out.kind = kind
  if (explicit) out.reason = planEntry.budgetReason
  return out
}

// Reads only the docs-sync key. Everything else in the frontmatter is none of
// this tool's business and must survive a write untouched.
export function parseFrontmatterStamp(text) {
  const fence = FENCE.exec(toLf(text))
  if (!fence) return null
  const lines = fence[1].split('\n')
  const start = lines.findIndex((l) => l === 'docs-sync:')
  if (start === -1) return null
  return parseBody(lines.slice(start + 1))
}

// The canonical shape wins when a doc somehow carries both: it is the one a
// write produces, so it is the one that was set last.
export function parseStamp(text) {
  const block = findStamp(text)
  if (block) return parseBody(block.lines.slice(block.open + 1, block.close))
  return parseFrontmatterStamp(text)
}

// Drops our block out of the frontmatter and nothing else. The fence itself goes
// only when docs-sync was the whole of it — other keys belong to whoever put
// them there.
export function stripFrontmatterStamp(source) {
  const text = toLf(source)
  const fence = FENCE.exec(text)
  if (!fence) return source
  const lines = fence[1].split('\n')
  const start = lines.findIndex((l) => l === 'docs-sync:')
  if (start === -1) return source

  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].trim() !== '' && !/^\s/.test(lines[i])) {
      end = i
      break
    }
  }
  const rest = [...lines.slice(0, start), ...lines.slice(end)]
  const body = text.slice(fence[0].length)
  if (rest.some((l) => l.trim() !== '')) return `---\n${rest.join('\n')}\n---\n` + body
  return body.replace(/^\n+/, '')
}

function appendStamp(text, meta) {
  const body = text.trimEnd()
  return body ? `${body}\n\n${renderStamp(meta)}` : renderStamp(meta)
}

// Shape conversion only: the baseline is carried across untouched. Moving a
// stamp is not the same act as setting one, and re-stamping a doc nobody
// re-read is the one irreversible mistake this tool must not make on its own.
export function migrateStamp(source) {
  const text = toLf(source)
  if (findStamp(text)) return null // already canonical
  const legacy = parseFrontmatterStamp(text)
  if (!legacy) throw new Error('doc is not tracked by docs-sync')
  return inEolOf(source, appendStamp(stripFrontmatterStamp(text), legacy))
}

export function writeVerified(source, sha) {
  return inEolOf(source, writeVerifiedLf(toLf(source), sha))
}

function writeVerifiedLf(text, sha) {
  const block = findStamp(text)
  if (block) {
    // Edited in place, so a hand-written field order or an extra line survives.
    const body = block.lines.slice(block.open + 1, block.close)
    const at = body.findIndex((l) => /^\s+verified:/.test(l))
    if (at === -1) body.push(`  verified: ${sha}`)
    else body[at] = `  verified: ${sha}`
    return [...block.lines.slice(0, block.open + 1), ...body, ...block.lines.slice(block.close)].join('\n')
  }

  const legacy = parseFrontmatterStamp(text)
  if (!legacy) throw new Error('doc is not tracked by docs-sync')
  // A legacy stamp is converted rather than updated: the rendered table is what
  // this shape exists to get rid of, and a write is when we already own the file.
  return appendStamp(stripFrontmatterStamp(text), { ...legacy, verified: sha })
}

// The git runner: stdout trimmed on exit 0 ('' for an empty success), null when git ran and exited non-zero, and a thrown GitError when git could not
// run, its output could not be read or it ran past its limit (spawnSync's `error`: ENOENT, ENOBUFS past maxBuffer, ETIMEDOUT). Every caller reads null as
// an ordinary git answer (`merge-base --is-ancestor` exit 1 = not an ancestor), so neither an overflow nor a timeout may look like one: an overflow once turned
// a stale doc's oversized changed-file list into `current`. 256 MiB and two minutes match skills/audit/'s git calls. The only direct git spawn in this file. It
// honours the repo's own config (fsmonitor, hooks, filter drivers), which is what /docs-sync on the user's own repo wants; a caller treating the checkout as
// untrusted — the audit census — passes snapshot a hardened runner with the same exit-0 / null contract instead.
export class GitError extends Error {}

const GIT_TIMEOUT_MS = 120_000

export function git(repo, args, { timeoutMs = GIT_TIMEOUT_MS } = {}) {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: timeoutMs })
  if (r.error) {
    const why = r.error.code === 'ENOBUFS' ? 'ENOBUFS (output over the buffer limit)' : (r.error.code ?? r.error.message)
    throw new GitError(`git ${args[0]}: ${why}`)
  }
  return r.status === 0 ? r.stdout.trim() : null
}

// True when the existing path `abs`, symlinks resolved, lies in `repo`.
function isInside(repo, abs) {
  return relativeInside(fs.realpathSync(repo), fs.realpathSync(abs)) !== null
}

// The git-tracked files matching pathspecs that are also on disk, as real paths. `-z` because ls-files otherwise C-quotes any non-ASCII name
// (core.quotePath), and it lists index entries, not files: a doc deleted but not committed is still listed, and planDrift's `planned-missing` is
// what reports a planned one gone missing, so every reader here sees only files it can open.
// A symlink whose target is outside the repo is left out too: the checkout is untrusted, and that text is not the repo's.
// The index holds an unmerged path once per stage, and the Set lists it once: `--deduplicate` needs git 2.31, and an older git would fail the listing.
export function lsFiles(repo, pathspecs, run = git) {
  return [...new Set((run(repo, ['ls-files', '-z', '--', ...pathspecs]) ?? '').split('\0'))]
    .filter((rel) => rel && fs.statSync(path.join(repo, rel), { throwIfNoEntry: false })?.isFile() && isInside(repo, path.join(repo, rel)))
}

export function trackedDocs(repo, run = git) {
  return lsFiles(repo, ['*.md'], run)
    .map((rel) => {
      const text = fs.readFileSync(path.join(repo, rel), 'utf8')
      return { path: rel, text, meta: parseStamp(text) }
    })
    .filter((doc) => doc.meta !== null)
}

export function statusOf(repo, doc, run = git) {
  if (!doc.meta.verified) return { state: 'unstamped' }
  if (doc.meta.sources.length === 0) return { state: 'no-sources' }
  // The stamp is any text a tracked doc holds, and git resolves more than commit ids as a revision: only a commit id is a baseline, so no other value
  // reaches git, or reads as `stale` to a caller that puts it into a command.
  if (!isCommitId(doc.meta.verified)) return { state: 'baseline-missing' }

  // An amended or rebased baseline still resolves — the object survives in the
  // reflog — so ancestry, not existence, is the question worth asking.
  // Exit 1 (not an ancestor) and an unknown object both read as null; exit 0 is ''.
  if (run(repo, ['merge-base', '--is-ancestor', doc.meta.verified, 'HEAD']) === null) return { state: 'baseline-missing' }

  // `-z` for the same reason as lsFiles: without it git C-quotes a non-ASCII name.
  const { sources, verified } = doc.meta
  const diff = (pathspecs) => run(repo, ['diff', '--name-only', '-z', '--end-of-options', `${verified}..HEAD`, '--', ...pathspecs])
  // Whether each pathspec names a file of the baseline commit or of the index: a source deleted since the baseline is known, a typo is not.
  const known = (pathspecs) => run(repo, ['ls-files', '-z', '--error-unmatch', `--with-tree=${verified}`, '--', ...pathspecs]) !== null
  const out = diff(sources)
  // One source git refuses (a path outside the repo) fails the whole diff, and one that names no file gives the same empty diff as one that did not change.
  // Either way that source was never compared, and no answer is never `current`. `bad` names those sources; it is empty when each source passes alone.
  if (out === null || !known(sources)) {
    return { state: 'bad-sources', bad: sources.filter((source) => diff([source]) === null || !known([source])) }
  }
  const changed = out.split('\0').filter(Boolean)
  return changed.length ? { state: 'stale', changed } : { state: 'current' }
}

// ---------------------------------------------------------------------------
// The plan file: docs/.docs-sync.yml — the repo's layout contract, written by
// bootstrap under user sign-off. This tool only reads and judges it; the one
// write surface stays writeVerified. Restricted line grammar in the same
// spirit as parseFrontmatter — no yaml dependency, any deviation throws.
export function parsePlan(text) {
  const plan = { version: null, layout: null, docs: [], outOfScope: [], overlapOk: [] }
  let list = null // which list the current items belong to
  let item = null // the item accepting field lines
  const fail = (n, why) => {
    throw new Error(`plan:${n}: ${why}`)
  }

  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const n = i + 1
    if (/^\s*#/.test(line) || /^\s*$/.test(line)) continue
    if (/\t/.test(line)) fail(n, 'tabs are not allowed')

    // The two value lines match the key only and trim the rest in code: a pattern that looks for the spaces at the line's end rescans every run of them, and
    // this text comes from an untrusted checkout.
    let m
    let value
    if ((m = /^(docs-sync-plan|layout|docs|out-of-scope|overlap-ok):/.exec(line)) && !/\s/.test((value = line.slice(m[0].length).trim()))) {
      item = null
      list = null
      if (m[1] === 'docs-sync-plan') plan.version = value
      else if (m[1] === 'layout') plan.layout = value
      else if (value) fail(n, `${m[1]}: takes no inline value`)
      else list = m[1]
      continue
    }
    if ((m = /^  - path:\s*(\S+)\s*$/.exec(line))) {
      if (!list) fail(n, 'list item outside docs: or out-of-scope:')
      if (list === 'overlap-ok') fail(n, 'overlap-ok items are `- pair: a ~ b`, not paths')
      item = { path: m[1] }
      ;(list === 'docs' ? plan.docs : plan.outOfScope).push(item)
      continue
    }
    // The tilde is required and spaced: doc paths may not contain whitespace, so
    // this cannot ambiguously split a real path.
    if ((m = /^  - pair:\s*(\S+)\s+~\s+(\S+)\s*$/.exec(line))) {
      if (list !== 'overlap-ok') fail(n, 'pair: belongs to overlap-ok items')
      if (m[1] === m[2]) fail(n, 'a pair must name two different docs')
      item = { pair: [m[1], m[2]] }
      plan.overlapOk.push(item)
      continue
    }
    if ((m = /^    (kind|note|reason|budget|budget-reason):/.exec(line)) && /^[^\r\u2028\u2029]+$/.test((value = line.slice(m[0].length).trim()))) {
      if (!item) fail(n, `${m[1]}: outside a list item`)
      if (list === 'docs' && m[1] === 'reason') fail(n, 'reason: belongs to out-of-scope items')
      if (list === 'out-of-scope' && m[1] !== 'reason') fail(n, `${m[1]}: belongs to docs items`)
      if (list === 'overlap-ok' && m[1] !== 'reason') fail(n, `${m[1]}: belongs to docs items`)
      item[m[1] === 'budget-reason' ? 'budgetReason' : m[1]] = value
      continue
    }
    fail(n, `unrecognized line: ${line.trim()}`)
  }

  if (plan.version !== '1') throw new Error(`plan: docs-sync-plan must be 1 (got ${plan.version ?? 'nothing'})`)
  if (!plan.layout) throw new Error('plan: layout is required')
  const seen = new Set()
  for (const e of [...plan.docs, ...plan.outOfScope]) {
    if (seen.has(e.path)) throw new Error(`plan: duplicate path ${e.path}`)
    seen.add(e.path)
  }
  // Only the exact id `as-is` lets a doc go kindless: a typo of it, or any other unknown id, is held to standard-1's rule.
  for (const d of plan.docs) {
    if (!d.kind) {
      if (plan.layout === 'as-is') continue
      throw new Error(`plan: ${d.path} has no kind`)
    }
    if (!KINDS.includes(d.kind)) throw new Error(`plan: ${d.path} has unknown kind ${d.kind}`)
  }
  for (const d of plan.docs) {
    const hasBudget = d.budget !== undefined
    if (hasBudget && d.budgetReason === undefined) throw new Error(`plan: ${d.path} has budget but no budget-reason`)
    if (!hasBudget && d.budgetReason !== undefined) throw new Error(`plan: ${d.path} has budget-reason but no budget`)
    if (hasBudget) {
      if (!/^[1-9]\d*$/.test(d.budget)) throw new Error(`plan: ${d.path} budget must be a positive integer (got ${d.budget})`)
      d.budget = Number(d.budget)
    }
  }
  for (const o of plan.outOfScope) {
    if (!o.reason) throw new Error(`plan: out-of-scope ${o.path} has no reason`)
  }
  // An exemption is a claim that two docs SHOULD share sources, so it carries the
  // same burden as out-of-scope: a stated reason, and both docs actually planned —
  // a pair naming a doc that does not exist would suppress nothing, silently.
  const plannedPaths = new Set(plan.docs.map((d) => d.path))
  for (const o of plan.overlapOk) {
    const label = o.pair.join(' ~ ')
    if (!o.reason) throw new Error(`plan: overlap-ok ${label} has no reason`)
    for (const p of o.pair) {
      if (!plannedPaths.has(p)) throw new Error(`plan: overlap-ok ${label} names ${p}, which is not in the plan`)
    }
  }
  return {
    version: 1,
    layout: plan.layout,
    docs: plan.docs,
    outOfScope: plan.outOfScope,
    overlapOk: plan.overlapOk,
  }
}

// Absent file = legacy mode (null). A malformed plan must throw — enforcement
// never silently downgrades to advisory because someone broke the contract. A
// symlinked plan throws too (readRepoFile): parse errors quote the file's lines.
export function readPlan(repo) {
  const text = readRepoFile(repo, PLAN_PATH)
  return text === null ? null : parsePlan(text)
}

export function normalizeSource(s) {
  const bare = s.replace(/^\.\//, '')
  // Not `/\/+$/`: a stamp can hold a long run of slashes that is not at the end, and the regex reads it again from each slash.
  let end = bare.length
  while (end > 0 && bare[end - 1] === '/') end--
  return bare.slice(0, end)
}

// Prefix containment at a path boundary: src/ covers src/lib/a.ts, while
// src/li does not cover src/lib.
export function coversPath(a, b) {
  return a === b || b.startsWith(a + '/')
}

// Two seam docs claiming mostly the same sources is the duplicate-home smell
// that produced a rival doc tree once. Front-door kinds (overview, readme,
// index) are legitimately broad and exempt; kindless legacy docs are exempt so
// legacy-mode output stays stable. Advisory in every mode: a shared types file
// between two seams is fine, and judgment decides which home survives.
//
// A plan may also declare a pair `overlap-ok` with a reason. That is for the
// legitimate case this heuristic cannot see: two docs describing the SAME code at
// different registers — a reference of what exists beside a rationale for why —
// where the shared sources are honest and narrowing either one would trade a true
// staleness signal for a quiet report.
export function overlapWarnings(docs, plan = null) {
  const exempt = new Set((plan?.overlapOk ?? []).map((o) => [...o.pair].sort().join('\0')))
  const seams = docs.filter((d) => d.meta.kind === 'subsystem' || d.meta.kind === 'workflow')
  const warnings = []
  for (let i = 0; i < seams.length; i++) {
    for (let j = i + 1; j < seams.length; j++) {
      if (exempt.has([seams[i].path, seams[j].path].sort().join('\0'))) continue
      const sa = seams[i].meta.sources.map(normalizeSource)
      const sb = seams[j].meta.sources.map(normalizeSource)
      if (!sa.length || !sb.length) continue
      const hits = (xs, ys) =>
        xs.filter((x) => ys.some((y) => coversPath(x, y) || coversPath(y, x))).length
      const ca = hits(sa, sb)
      const cb = hits(sb, sa)
      if (ca / sa.length >= OVERLAP_THRESHOLD && cb / sb.length >= OVERLAP_THRESHOLD) {
        warnings.push(
          `${seams[i].path} ~ ${seams[j].path} share ${ca}/${sa.length} and ${cb}/${sb.length} sources`,
        )
      }
    }
  }
  return warnings
}

// Layout is enforced through paths, which are checkable — doc shape (headings)
// stays an authoring concern. Under standard-1 (and any unknown id), `plan` only
// gates the kindless complaint: legacy repos may track docs without kinds forever.
// An `as-is` plan judges neither placement nor kinds — only that a declared kind
// is a real one.
export function kindViolations(docs, plan) {
  const asIs = plan?.layout === 'as-is'
  const violations = []
  const byKind = {}
  for (const d of docs) {
    const kind = d.meta.kind
    if (kind === undefined) {
      if (plan && !asIs) violations.push(`kindless: ${d.path} is tracked but declares no kind`)
      continue
    }
    if (!KINDS.includes(kind)) {
      violations.push(`unknown-kind: ${d.path} declares ${kind}`)
      continue
    }
    if (asIs) continue
    ;(byKind[kind] ??= []).push(d.path)
    if (kind in LAYOUT.dirs) {
      const dir = LAYOUT.dirs[kind]
      const direct = d.path.startsWith(dir) && !d.path.slice(dir.length).includes('/')
      if (!direct) violations.push(`kind-mismatch: ${d.path} declares ${kind} but is not a direct child of ${dir}`)
    } else if (kind in LAYOUT.fixed) {
      if (d.path !== LAYOUT.fixed[kind]) violations.push(`kind-mismatch: ${d.path} declares ${kind} but the ${kind} lives at ${LAYOUT.fixed[kind]}`)
    } else if (kind === 'index') {
      if (!LAYOUT.indexPaths.includes(d.path)) violations.push(`kind-mismatch: ${d.path} declares index but only ${LAYOUT.indexPaths.join(', ')} may`)
    }
  }
  for (const kind of LAYOUT.unique) {
    const paths = byKind[kind] ?? []
    if (paths.length > 1) violations.push(`duplicate-${kind}: ${paths.join(', ')} — at most one doc may declare ${kind}`)
  }
  return violations
}

// The plan is the contract; this reports every way the tree disagrees with it.
// Under standard-1, `unaccounted` is the rival-tree closer: every git-tracked
// markdown file must be planned or explicitly out-of-scope, so a duplicate tree
// cannot grow back silently — not even one that carries no docs-sync blocks.
// An `as-is` plan keeps the membership checks (planned-missing, planned-untracked,
// tracked-not-in-plan, out-of-scope-tracked) and drops kind-disagree and the sweep.
export function planDrift(repo, plan, docs, run = git) {
  const asIs = plan.layout === 'as-is'
  const drift = []
  const planned = new Map(plan.docs.map((d) => [d.path, d]))
  const covered = (p) => plan.outOfScope.some((o) => coversPath(normalizeSource(o.path), p))

  for (const doc of docs) {
    const entry = planned.get(doc.path)
    if (!entry) {
      drift.push(
        covered(doc.path)
          ? `out-of-scope-tracked: ${doc.path} carries a docs-sync block but is covered by an out-of-scope entry`
          : `tracked-not-in-plan: ${doc.path} carries a docs-sync block but is not in the plan`,
      )
      continue
    }
    if (!asIs && entry.kind !== doc.meta.kind) {
      drift.push(`kind-disagree: ${doc.path} — plan says ${entry.kind}, the stamp says ${doc.meta.kind ?? 'nothing'}`)
    }
  }

  const trackedPaths = new Set(docs.map((d) => d.path))
  for (const entry of plan.docs) {
    if (!fs.existsSync(path.join(repo, entry.path))) drift.push(`planned-missing: ${entry.path} is planned but missing on disk`)
    else if (!trackedPaths.has(entry.path)) drift.push(`planned-untracked: ${entry.path} is planned but not tracked (no docs-sync stamp closing the file, or not committed to git)`)
  }

  const all = asIs ? [] : lsFiles(repo, ['*.md'], run)
  for (const rel of all) {
    // Tracked docs already got the more specific complaint above.
    if (planned.has(rel) || covered(rel) || trackedPaths.has(rel)) continue
    if (IGNORED_BASENAMES.includes(path.basename(rel).toLowerCase())) continue
    if (rel.split('/').slice(0, -1).some((seg) => IGNORED_DIRS.includes(seg))) continue
    drift.push(`unaccounted: ${rel} is neither planned nor covered by an out-of-scope entry`)
  }

  if (!LAYOUTS.includes(plan.layout)) {
    drift.push(`layout-drift: plan declares layout ${plan.layout}, this tool implements ${LAYOUTS.join(', ')} — run migration or update the skill`)
  }
  return drift
}

// GitHub's slug of a heading's rendered text. Unicode-aware, as its slugger is: letters, marks and digits in any script survive (`## Café` → `café`), and so
// do `_`, `-` and the joiners inside a word, but not `²` or `½`. One hyphen per space, not per run: GitHub strips "&" and keeps the two spaces around it, so
// "Reports & exit" anchors as "reports--exit". Only the space itself counts: a line break, a tab and a no-break space go without a hyphen.
const slugOf = (rendered) => rendered.toLowerCase().replace(/[^\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\u200c\u200d -]/gu, '').replaceAll(' ', '-')

// A heading's slug before any `-1` suffix. GitHub slugs what the heading renders to, so a link counts by its text, `_emphasis_` without its markers and a tag
// not at all. Nothing is trimmed here: blockLines trimmed the source, and the space an emoji leaves behind stays, so `## 🚀 Go` anchors as `-go`. `labels` holds
// the doc's link reference definitions.
export function slugify(heading, labels = new Set()) {
  return slugOf(renderInline(heading, { labels }).text)
}

// The headings and the link reference labels of a doc, as blockLines reads them; the other blocks that hold text or HTML come along for their tags.
function blocksOf(text) {
  const lines = blockLines(toLf(text))
  return { blocks: lines.filter((line) => line.text !== undefined), labels: new Set(lines.flatMap((line) => line.definitions ?? []).map(({ label }) => label)) }
}

const tagsOf = (block, labels) => renderInline(block.text, { labels, html: block.kind === 'html' }).tags

// The slugs of the raw `<h1>` to `<h6>` elements in one block. GitHub does not trim these, and in an HTML block their content is not Markdown.
function rawHeadingSlugs(block, labels) {
  const slugs = []
  let open = null
  for (const tag of tagsOf(block, labels)) {
    if (!/^h[1-6]$/.test(tag.name)) continue
    if (tag.closing && open?.name === tag.name) {
      slugs.push(slugOf(renderInline(block.text.slice(open.end, tag.start), { labels, html: block.kind === 'html' }).text))
    }
    open = tag.closing ? null : tag
  }
  return slugs
}

function slugsOf({ blocks, labels }) {
  const seen = new Set()
  const nextSuffix = new Map() // base slug → the first suffix not tried yet, so many equal headings do not each count from 1
  const slugs = blocks.flatMap((block) => {
    if (block.kind !== 'heading') return rawHeadingSlugs(block, labels)
    return block.text === '' ? [] : [slugify(block.text, labels)]
  })
  return slugs.map((base) => {
    let slug = base
    if (seen.has(base)) {
      let n = nextSuffix.get(base) ?? 1
      while (seen.has(`${base}-${n}`)) n++
      slug = `${base}-${n}`
      nextSuffix.set(base, n + 1)
    }
    seen.add(slug)
    return slug
  })
}

// The anchor GitHub gives each heading of a doc, in document order: `#` headings, underlined ones and raw `<h2>` elements, in a list item or a quote too, but
// none in code, a comment or frontmatter. A slug already taken in this doc gets GitHub's `-1`, `-2`, … suffix, skipping any suffixed form that is itself taken
// (`## Notes` twice → `notes`, `notes-1`). test/github-cases.mjs holds the anchors GitHub's own renderer gave.
export function headingsOf(text) {
  return slugsOf(blocksOf(text))
}

// Every anchor a link into this doc can name: its headings' slugs, each `id` of an HTML tag and each `name` of an `<a>`, compared as written.
export function anchorsOf(text) {
  const doc = blocksOf(text)
  const anchors = new Set(slugsOf(doc))
  for (const block of doc.blocks) {
    for (const { name, attributes } of tagsOf(block, doc.labels)) {
      if (attributes.has('id')) anchors.add(attributes.get('id'))
      if (name === 'a' && attributes.has('name')) anchors.add(attributes.get('name'))
    }
  }
  return anchors
}

// Dead links and anchors in one doc, read through md-links.mjs's parser: the links GitHub renders, so none in code or a comment. A leading `/` is the repo
// root; anything else is tried doc-relative first, then repo-relative, since docs here are written both ways. `target` is the link as written.
export function checkLinks(repo, docPath, text) {
  const own = anchorsOf(text)
  const targetAnchors = new Map() // target file → its anchors, so many links to one doc read and parse it once
  const docRel = docPath.split(path.sep).join('/')
  const dead = []

  for (const link of parseLinks(text)) {
    const at = { line: link.line, target: link.raw }
    if (link.path === null) {
      if (link.anchor !== null && !own.has(link.anchor)) dead.push({ ...at, reason: 'no such heading in this doc' })
      continue
    }
    const resolved = resolveLinkTarget(docRel, link.path)
    const candidates = link.path.startsWith('/') ? [resolved] : [resolved, path.posix.normalize(link.path)]
    // A target above the repo root is checked against nobody's disk but the author's: live on one machine, dead in CI. It is dead everywhere.
    const inside = candidates.filter((rel) => rel !== '..' && !rel.startsWith('../'))
    if (inside.length === 0) {
      dead.push({ ...at, reason: 'outside the repo' })
      continue
    }
    const found = inside.map((rel) => path.join(repo, rel)).find((abs) => fs.existsSync(abs))
    if (!found) {
      dead.push({ ...at, reason: 'no such file' })
      continue
    }
    if (link.anchor !== null && found.endsWith('.md')) {
      // Only an anchor makes the target be read, so only then does it matter what a symlink in an untrusted checkout points at: another file, or a device.
      if (!isInside(repo, found)) {
        dead.push({ ...at, reason: 'outside the repo' })
        continue
      }
      if (!fs.statSync(found).isFile()) {
        dead.push({ ...at, reason: 'not a file' })
        continue
      }
      if (!targetAnchors.has(found)) targetAnchors.set(found, anchorsOf(fs.readFileSync(found, 'utf8')))
      if (!targetAnchors.get(found).has(link.anchor)) dead.push({ ...at, reason: 'no such heading in the target doc' })
    }
  }

  return dead
}

// Everything the report prints, as data, for a caller that grades it (`/audit`'s census). Read-only. A malformed plan throws, as readPlan does; outside a
// git work tree there is nothing to judge — the states are git facts — so the answer is empty whatever is on disk.
//   plan       null, or { layout, docs: [{ path, kind? }], outOfScope: [path] }
//   docs       by path: one per tracked doc { path, kind?, state, verified?, sources, changed?, bad?, deadLinks }, plus { state: 'untracked' } for a
//              planned doc git lists that carries no closing stamp block
//   overlaps   overlapWarnings, verbatim
//   violations kindViolations + planDrift, verbatim, as main prints them
export function snapshot(repo, { git: run = git } = {}) {
  if (run(repo, ['rev-parse', '--is-inside-work-tree']) !== 'true') return { plan: null, docs: [], overlaps: [], violations: [] }
  const plan = readPlan(repo)
  const tracked = trackedDocs(repo, run)

  const planned = new Map((plan?.docs ?? []).map((d) => [d.path, d]))
  // Only planned docs are measured: `lines`, and a `budget` (plus `overBudget` past its cap) when one applies. Exactly the cap is not over.
  const measure = (entry, text, stampKind) => {
    const p = planned.get(entry.path)
    if (!p) return entry
    entry.lines = proseLines(text)
    const budget = budgetOf(p, stampKind, plan.layout)
    if (budget) {
      entry.budget = budget
      if (entry.lines > budget.max) entry.overBudget = true
    }
    return entry
  }

  const docs = tracked.map((doc) => {
    const status = statusOf(repo, doc, run)
    const entry = { path: doc.path }
    if (doc.meta.kind !== undefined) entry.kind = doc.meta.kind
    entry.state = status.state
    if (doc.meta.verified) entry.verified = doc.meta.verified
    entry.sources = doc.meta.sources
    if (status.state === 'stale') entry.changed = status.changed
    if (status.state === 'bad-sources') entry.bad = status.bad
    entry.deadLinks = checkLinks(repo, doc.path, doc.text)
    return measure(entry, doc.text, doc.meta.kind)
  })

  if (plan) {
    const stamped = new Set(tracked.map((d) => d.path))
    const listed = new Set(lsFiles(repo, plan.docs.map((d) => d.path), run))
    for (const p of plan.docs) {
      if (stamped.has(p.path) || !listed.has(p.path)) continue
      const entry = { path: p.path, ...(p.kind ? { kind: p.kind } : {}), state: 'untracked', sources: [], deadLinks: [] }
      docs.push(measure(entry, fs.readFileSync(path.join(repo, p.path), 'utf8'), undefined))
    }
  }
  docs.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

  return {
    plan: plan && {
      layout: plan.layout,
      docs: plan.docs.map((d) => ({
        path: d.path,
        ...(d.kind ? { kind: d.kind } : {}),
        ...(d.budget !== undefined ? { budget: d.budget, budgetReason: d.budgetReason } : {}),
      })),
      outOfScope: plan.outOfScope.map((o) => o.path),
    },
    docs,
    overlaps: overlapWarnings(tracked, plan),
    violations: [...kindViolations(tracked, plan), ...(plan ? planDrift(repo, plan, tracked, run) : [])],
  }
}

const USAGE = `usage:
  provenance.mjs [--repo <path>]
  provenance.mjs --stamp <doc> [--repo <path>]
  provenance.mjs --migrate <doc>|--migrate-all [--repo <path>]`

// A git that could not run, overflowed or ran past its limit is an environment error: exit 2 with one line, never 1, which means dead links, bad sources or
// layout violations.
export function main(argv) {
  try {
    return runCli(argv)
  } catch (e) {
    if (!(e instanceof GitError)) throw e
    console.error(`docs-sync: ${e.message}`)
    return 2
  }
}

function runCli(argv) {
  let repo = process.cwd()
  let stamp = null
  let migrate = null
  let migrateAll = false
  const args = [...argv]
  while (args.length) {
    const arg = args.shift()
    // A value flag at the end, or followed by another flag, would otherwise read as absent and fall through to the report with exit 0.
    if ((arg === '--repo' || arg === '--stamp' || arg === '--migrate') && (args[0] === undefined || args[0].startsWith('--'))) {
      console.error(`missing value for ${arg}\n${USAGE}`)
      return 2
    }
    if (arg === '--repo') repo = path.resolve(args.shift())
    else if (arg === '--stamp') stamp = args.shift()
    else if (arg === '--migrate') migrate = args.shift()
    else if (arg === '--migrate-all') migrateAll = true
    else {
      console.error(`unknown argument: ${arg}\n${USAGE}`)
      return 2
    }
  }

  // A mistyped --repo or a plain directory is a usage error in every mode, not a clean repo with nothing tracked.
  if (git(repo, ['rev-parse', '--is-inside-work-tree']) !== 'true') {
    console.error(`not a git repository: ${repo}`)
    return 2
  }

  // Shape only, never a baseline: --migrate-all is safe in a way --stamp-all
  // could never be, because it cannot discard a work-list.
  if (migrate || migrateAll) {
    const targets = migrate ? [migrate] : trackedDocs(repo).map((d) => d.path)
    let moved = 0
    for (const rel of targets) {
      const abs = path.join(repo, rel)
      // A missing or untracked doc is a usage error (exit 2), never a stack trace on exit 1, which reads as "dead links found".
      let out
      try {
        out = migrateStamp(fs.readFileSync(abs, 'utf8'))
      } catch (e) {
        console.error(`${rel}: ${e.code === 'ENOENT' ? 'cannot read: no such file' : e.message}`)
        return 2
      }
      if (out === null) {
        if (migrate) console.log(`${rel} already carries a comment stamp`)
        continue
      }
      writeThrough(abs, out)
      console.log(`moved the stamp to the bottom of ${rel}`)
      moved++
    }
    if (migrateAll) console.log(`\n${moved} of ${targets.length} doc(s) converted`)
    return 0
  }

  if (stamp) {
    const abs = path.join(repo, stamp)
    const head = git(repo, ['rev-parse', 'HEAD'])
    // The work-tree check above has passed, so this is a repository whose HEAD names no commit: a `git init` nobody has committed to.
    if (!head) {
      console.error(`no commit to stamp against yet: ${repo}`)
      return 2
    }
    // A missing or untracked doc is a usage error (exit 2), never a stack trace on exit 1, which reads as "dead links found".
    let text
    try {
      text = fs.readFileSync(abs, 'utf8')
    } catch (e) {
      console.error(`cannot read ${stamp}: ${e.code === 'ENOENT' ? 'no such file' : e.message}`)
      return 2
    }
    let out
    try {
      out = writeVerified(text, head)
    } catch (e) {
      console.error(`${stamp}: ${e.message}`)
      return 2
    }
    writeThrough(abs, out)
    console.log(`stamped ${stamp} at ${head.slice(0, 7)}`)
    return 0
  }

  // The plan is read before anything else: a malformed contract halts loudly
  // (exit 2) rather than silently downgrading the repo to advisory mode.
  let plan
  try {
    plan = readPlan(repo)
  } catch (e) {
    console.error(`plan error: ${e.message}`)
    return 2
  }

  // One snapshot, printed: a second look at any of it would repeat the git and link work. It also lists planned docs without a stamp; those are not
  // tracked, and only the budget section reports them.
  const snap = snapshot(repo)
  const docs = snap.docs.filter((d) => d.state !== 'untracked')
  if (docs.length === 0 && !plan) {
    console.log('no docs carry a docs-sync block — nothing is tracked yet')
    return 0
  }

  const width = Math.max(0, ...docs.map((d) => d.path.length))
  const planNote = plan
    ? `plan: ${PLAN_PATH} (${plan.layout})`
    : 'plan: none (legacy mode — layout checks advisory)'
  console.log(`docs-sync — ${docs.length} doc(s) tracked, ${planNote}\n`)
  for (const doc of docs) {
    console.log(`${doc.path.padEnd(width)}  ${doc.state}`)
    if (doc.state === 'stale') {
      console.log(`${' '.repeat(width)}  baseline ${doc.verified.slice(0, 7)}`)
      for (const file of doc.changed) console.log(`${' '.repeat(width)}  changed: ${file}`)
    }
    if (doc.state === 'unstamped') {
      console.log(`${' '.repeat(width)}  sources: ${doc.sources.join(', ')}`)
    }
    if (doc.state === 'baseline-missing') {
      const why = isCommitId(doc.verified) ? `${doc.verified} is not an ancestor of HEAD` : `${doc.verified.slice(0, 40)} is not a commit id`
      console.log(`${' '.repeat(width)}  baseline ${why}`)
    }
    if (doc.state === 'bad-sources') {
      for (const source of doc.bad) console.log(`${' '.repeat(width)}  bad source: ${source}`)
    }
  }

  if (snap.violations.length) {
    console.log(`\nlayout: ${snap.violations.length} violation(s)`)
    for (const l of snap.violations) console.log(`  ${l}`)
  }

  if (snap.overlaps.length) {
    console.log(`\noverlap: ${snap.overlaps.length} warning(s)`)
    for (const o of snap.overlaps) console.log(`  ${o}`)
  }

  // Informational only, so it never reaches the exit code.
  const over = snap.docs.filter((d) => d.overBudget)
  if (over.length) {
    console.log(`\nbudget: ${over.length} over`)
    for (const d of over) {
      const why = d.budget.reason !== undefined ? ` — exempt: ${d.budget.reason}` : ''
      console.log(`  ${d.path} ${d.lines}/${d.budget.max} prose lines${why}`)
    }
  }

  const dead = docs.flatMap((doc) => doc.deadLinks.map((d) => ({ ...d, doc: doc.path })))
  if (dead.length) {
    console.log(`\nlinks: ${dead.length} dead`)
    for (const d of dead) console.log(`  ${d.doc}:${d.line} -> ${d.target} (${d.reason})`)
  }

  // Without a plan only dead links and bad sources fail the run: both are a doc naming a path that is not there to read.
  // A plan file is the opt-in that gives layout violations teeth.
  if (dead.length || docs.some((d) => d.state === 'bad-sources')) return 1
  if (plan && snap.violations.length) return 1
  return 0
}

// Run as a script, not as an import from the tests. Compared by REAL path on both sides: SKILL.md's invocation goes through ~/.claude/skills, a symlink,
// and argv[1] keeps the link while import.meta.url is already resolved — comparing them raw never matched, skipped main(), and exited 0 with no output, so a
// repo full of drift read as clean.
function invokedDirectly() {
  if (!process.argv[1]) return false
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (invokedDirectly()) {
  process.exit(main(process.argv.slice(2)))
}
