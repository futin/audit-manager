/**
 * @jest-environment jsdom
 */
import { render, screen } from '@testing-library/react';
import { useEffect, useState } from 'react';

function Late({ ms }: { ms: number }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), ms);
    return () => clearTimeout(timer);
  }, [ms]);
  return shown ? <p>arrived</p> : null;
}

// Testing Library gives up after 1 s by default, which a 100-row view under coverage on a CI runner can exceed. test/async-wait.ts raises it for every suite.
it('a findBy query with no timeout of its own still finds what takes longer than 1 s to appear', async () => {
  render(<Late ms={1_500} />);
  expect(await screen.findByText('arrived')).toBeTruthy();
});
