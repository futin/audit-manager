#!/usr/bin/env node
// Renders each design-canvas board (`*.dc.html`) in a folder to a static page under `html/`: runs the board's renderVals() once with its initial
// state, expands <sc-for> / <sc-if> / {{…}}, and drops handler attributes. The result is what /ui-verify and FE tests open as the mock.
// Usage: node docs/design/render-mocks.mjs [folder]   (default: docs/design/mockups next to this script)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const get = (scope, expr) => expr.trim().split('.').reduce((o, k) => (o == null ? undefined : o[k]), scope);
const literal = (expr) => (expr === 'true' ? true : expr === 'false' ? false : /^-?\d+(\.\d+)?$/.test(expr) ? Number(expr) : undefined);
const value = (scope, expr) => { const l = literal(expr.trim()); return l !== undefined ? l : get(scope, expr); };
const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Index just past the </tag> that closes the <tag …> opened before `from`, counting nested opens of the same tag.
function closeOf(html, tag, from) {
  const re = new RegExp(`<${tag}\\b|</${tag}>`, 'g');
  re.lastIndex = from;
  let depth = 1;
  for (let m; (m = re.exec(html)); ) {
    depth += m[0].startsWith('</') ? -1 : 1;
    if (depth === 0) return { innerEnd: m.index, end: re.lastIndex };
  }
  throw new Error(`unclosed <${tag}>`);
}

function expand(html, scope) {
  let out = '';
  let i = 0;
  const open = /<(sc-for|sc-if)\b([^>]*)>/g;
  for (let m; (m = open.exec(html)); ) {
    const [whole, tag, attrs] = m;
    const { innerEnd, end } = closeOf(html, tag, m.index + whole.length);
    const inner = html.slice(m.index + whole.length, innerEnd);
    out += fill(html.slice(i, m.index), scope);
    const attr = (n) => (attrs.match(new RegExp(`${n}="\\{\\{([^}]*)\\}\\}"`)) || [])[1];
    if (tag === 'sc-for') {
      const as = (attrs.match(/as="([^"]*)"/) || [])[1];
      const list = value(scope, attr('list')) || [];
      out += list.map((item) => expand(inner, { ...scope, [as]: item })).join('');
    } else if (value(scope, attr('value'))) {
      out += expand(inner, scope);
    }
    i = end;
    open.lastIndex = end;
  }
  return out + fill(html.slice(i), scope);
}

function fill(html, scope) {
  return html
    .replace(/\s[\w-]+="\{\{([^}]*)\}\}"/g, (all, expr) => (typeof value(scope, expr) === 'function' ? '' : all))
    .replace(/\{\{([^}]*)\}\}/g, (_, expr) => esc(value(scope, expr)));
}

export function renderBoard(source) {
  const helmet = (source.match(/<helmet>([\s\S]*?)<\/helmet>/) || [, ''])[1].trim();
  const body = source.match(/<x-dc>([\s\S]*?)<\/x-dc>/)[1].replace(/<helmet>[\s\S]*?<\/helmet>/, '').trim();
  const title = (source.match(/<title>([\s\S]*?)<\/title>/) || [, 'Mock'])[1];
  const code = (source.match(/<script type="text\/x-dc"[^>]*>([\s\S]*?)<\/script>/) || [, ''])[1];
  class DCLogic { constructor(props) { this.props = props || {}; this.state = {}; } setState() {} }
  const Component = code ? new Function('DCLogic', `${code}\nreturn Component;`)(DCLogic) : null;
  const vals = Component ? new Component({}).renderVals() : {};
  const html = expand(body, vals).replace(/href="([\w-]+)\.dc\.html"/g, (_, n) => `href="${n}.html"`);
  if (/<sc-|\{\{/.test(html)) throw new Error('unexpanded template left');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><meta name="viewport" content="width=device-width, initial-scale=1">\n${helmet}\n</head><body>\n${html}\n</body></html>\n`;
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(self)) {
  const dir = path.resolve(process.argv[2] || path.join(path.dirname(self), 'mockups'));
  fs.mkdirSync(path.join(dir, 'html'), { recursive: true });
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.dc.html')).sort()) {
    const out = path.join(dir, 'html', f.replace(/\.dc\.html$/, '.html'));
    fs.writeFileSync(out, renderBoard(fs.readFileSync(path.join(dir, f), 'utf8')));
    console.log(path.relative(process.cwd(), out));
  }
}
