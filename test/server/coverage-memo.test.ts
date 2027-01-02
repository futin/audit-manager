import { MEMO_SIZE, WindowAnswers } from '../../server/src/coverage/memo';

describe('WindowAnswers', () => {
  /** A store holding as many answers as it can: `0`, the oldest, to `31`. */
  const full = () => {
    const store = new WindowAnswers();
    for (let n = 0; n < MEMO_SIZE; n += 1) store.set(String(n), { n });
    return store;
  };

  it('drops the answer used longest ago for the 33rd', () => {
    const store = full();
    expect(MEMO_SIZE).toBe(32);
    store.set('new', { n: 32 });
    expect([store.get('0'), store.get('1'), store.get('new')]).toEqual([undefined, { n: 1 }, { n: 32 }]);
  });

  it('counts a read as use', () => {
    const store = full();
    store.get('0');
    store.set('new', { n: 32 });
    expect([store.get('0'), store.get('1')]).toEqual([{ n: 0 }, undefined]);
  });

  it('replaces the answer of a key it holds without dropping another', () => {
    const store = full();
    store.set('5', { n: 50 });
    expect([store.get('0'), store.get('5')]).toEqual([{ n: 0 }, { n: 50 }]);
  });
});
