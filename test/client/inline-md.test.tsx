/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { cleanup, render } from '@testing-library/react';
import { inlineMd } from '../../client/src/lib/inlineMd';

afterEach(() => cleanup());

describe('inlineMd', () => {
  it('turns code spans and bold into elements and leaves the rest as text', () => {
    const { container } = render(<p>{inlineMd('run `pnpm test` **now** <script>')}</p>);
    expect(container.querySelectorAll('code')).toHaveLength(1);
    expect(container.querySelector('code')).toHaveTextContent('pnpm test');
    expect(container.querySelectorAll('strong')).toHaveLength(1);
    expect(container.querySelector('strong')).toHaveTextContent('now');
    expect(container.textContent).toBe('run pnpm test now <script>');
    expect(container.querySelector('script')).toBeNull();
  });

  it('does not read markup inside a span, and leaves an unclosed marker alone', () => {
    const { container } = render(<p>{inlineMd('`<b>x</b>` and **open and `a`')}</p>);
    expect(container.querySelector('b')).toBeNull();
    expect(container.querySelectorAll('code')).toHaveLength(2);
    expect(container.querySelector('strong')).toBeNull();
    expect(container.textContent).toBe('<b>x</b> and **open and a');
  });
});
