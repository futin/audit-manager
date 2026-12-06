import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * docs/design/render-mocks.mjs turns each design-canvas board into the static page /ui-verify and the FE tests open as the mock, so a template bug there
 * silently changes the reference every view is checked against. renderBoard is ESM, so it is loaded through the server's import-esm.cjs bridge, as
 * test/bin/plugin-sync.test.ts loads bin/.
 */
const SCRIPT = join(__dirname, '..', '..', 'docs', 'design', 'render-mocks.mjs');
const MOCKUPS = join(__dirname, '..', '..', 'docs', 'design', 'mockups');

type RenderBoard = (source: string) => string;
let renderBoard: RenderBoard;

beforeAll(async () => {
  const importEsm = require(join(__dirname, '..', '..', 'server', 'src', 'skill', 'import-esm.cjs')) as (url: string) => Promise<{ renderBoard: RenderBoard }>;
  ({ renderBoard } = await importEsm(pathToFileURL(SCRIPT).href));
});

/** A minimal board: `body` inside <x-dc>, and a Component whose renderVals() returns `vals` (a JS expression, so a value can be a function). */
const board = (body: string, vals = '{}'): string =>
  `<title>T</title><x-dc>${body}</x-dc><script type="text/x-dc">class Component extends DCLogic { renderVals() { return ${vals}; } }</script>`;

/** The rendered <body> content alone, without the page wrapper renderBoard adds around it. */
const render = (body: string, vals?: string): string => {
  const page = renderBoard(board(body, vals));
  return page.slice(page.indexOf('<body>\n') + '<body>\n'.length, page.indexOf('\n</body>'));
};

describe('renderBoard', () => {
  it('repeats an <sc-for> body once per item, filling each item into its {{…}}', () => {
    expect(render('<ul><sc-for list="{{rows}}" as="r"><li>{{r.name}}</li></sc-for></ul>', "{ rows: [{ name: 'a' }, { name: 'b' }, { name: 'c' }] }")).toBe(
      '<ul><li>a</li><li>b</li><li>c</li></ul>'
    );
  });

  it('keeps an <sc-if> body when its value is truthy', () => {
    expect(render('<p><sc-if value="{{on}}">shown</sc-if>.</p>', '{ on: true }')).toBe('<p>shown.</p>');
  });

  it('drops an <sc-if> body when its value is falsy', () => {
    expect(render('<p><sc-if value="{{on}}">shown</sc-if>.</p>', '{ on: false }')).toBe('<p>.</p>');
  });

  it('renders an <sc-for> nested inside an <sc-if> once', () => {
    expect(render('<sc-if value="{{on}}"><sc-for list="{{xs}}" as="x">[{{x}}]</sc-for></sc-if>|', '{ on: true, xs: [1, 2] }')).toBe('[1][2]|');
  });

  it('renders an <sc-if> nested inside an <sc-for> per item, by that item', () => {
    expect(
      render('<sc-for list="{{xs}}" as="x"><sc-if value="{{x.on}}">{{x.n}}</sc-if>;</sc-for>', "{ xs: [{ on: true, n: 'a' }, { on: false, n: 'b' }, { on: true, n: 'c' }] }")
    ).toBe('a;;c;');
  });

  // closeOf counts nested opens of the same tag: without that, the inner close would end the outer block and leave its tail (and a stray </sc-if>) behind.
  it('closes an <sc-if> at its own end tag, not at a nested <sc-if>\'s', () => {
    expect(render('<sc-if value="{{a}}">A<sc-if value="{{b}}">B</sc-if>C</sc-if>D', '{ a: false, b: true }')).toBe('D');
    expect(render('<sc-if value="{{a}}">A<sc-if value="{{b}}">B</sc-if>C</sc-if>D', '{ a: true, b: false }')).toBe('ACD');
  });

  it('closes an <sc-for> at its own end tag, not at a nested <sc-for>\'s', () => {
    expect(render('<sc-for list="{{rows}}" as="r"><sc-for list="{{r.cells}}" as="c">{{c}}</sc-for>;</sc-for>', '{ rows: [{ cells: [1, 2] }, { cells: [3] }] }')).toBe(
      '12;3;'
    );
  });

  it('reads true, false, negative and decimal literals in an expression as values, not scope keys', () => {
    expect(render('<sc-if value="{{true}}">T</sc-if><sc-if value="{{false}}">F</sc-if> {{-2}} {{1.5}}', "{ true: false, false: true, '-2': 'key', '1.5': 'key' }")).toBe(
      'T -2 1.5'
    );
  });

  it('drops an attribute bound to a function and fills one bound to a value', () => {
    expect(render('<button title="{{label}}" onClick="{{go}}">x</button>', "{ label: 'Go', go: () => 1 }")).toBe('<button title="Go">x</button>');
  });

  it('throws on an unclosed <sc-for>', () => {
    expect(() => render('<sc-for list="{{xs}}" as="x">{{x}}', '{ xs: [1] }')).toThrow('unclosed <sc-for>');
  });

  it('throws when the template leaves {{ behind', () => {
    expect(() => render('<p>{{name</p>', "{ name: 'n' }")).toThrow('unexpanded template left');
  });

  it('renders every committed board in docs/design/mockups without throwing', () => {
    const boards = readdirSync(MOCKUPS).filter((name) => name.endsWith('.dc.html'));

    expect(boards.length).toBeGreaterThan(0);
    for (const name of boards) expect(() => renderBoard(readFileSync(join(MOCKUPS, name), 'utf8'))).not.toThrow();
  });

  // /ui-verify and the FE tests open html/<Board>.html as the mock: a board edited without re-running render-mocks.mjs leaves them checking the old design.
  it.each(readdirSync(MOCKUPS).filter((name) => name.endsWith('.dc.html')))('html/ render of %s is current (re-run node docs/design/render-mocks.mjs)', (name) => {
    const committed = readFileSync(join(MOCKUPS, 'html', name.replace(/\.dc\.html$/, '.html')), 'utf8');
    expect(renderBoard(readFileSync(join(MOCKUPS, name), 'utf8'))).toBe(committed);
  });
});
