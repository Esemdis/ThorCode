import { describe, it, expect } from 'vitest';
import { showCard, yoursFirst, followedKeys } from './emailTemplate.js';

// Where each name first appears in the card's HTML, to read the order the
// email lists the acts in.
const lineupOrderIn = (html, names) => names.map((name) => html.indexOf(name));
const isAscending = (positions) => positions.every((p, i) => p >= 0 && (i === 0 || p > positions[i - 1]));

describe('yoursFirst', () => {
  it('puts the acts you love before the ones you like before the ones you follow', () => {
    const keys = followedKeys([
      { name: 'Ghost', tier: 'FOLLOW' },
      { name: 'Opeth', tier: 'LOVE' },
      { name: 'Gojira', tier: 'LIKE' },
    ]);

    expect(yoursFirst(['Mgła', 'Ghost', 'Gojira', 'Opeth'], keys)).toEqual(['Opeth', 'Gojira', 'Ghost', 'Mgła']);
  });

  it('keeps the bill order among acts of one tier and among the acts you do not follow', () => {
    // The bill's order can say which day or stage an act is on, so only your
    // own acts move; nothing else is reshuffled.
    const keys = followedKeys([{ name: 'Ghost', tier: 'LIKE' }, { name: 'Opeth', tier: 'LIKE' }]);

    expect(yoursFirst(['Zeal & Ardor', 'Opeth', 'Amenra', 'Ghost', 'Baroness'], keys))
      .toEqual(['Opeth', 'Ghost', 'Zeal & Ardor', 'Amenra', 'Baroness']);
  });

  it('matches your act however the source wrote its name', () => {
    const keys = followedKeys([{ name: 'Architects', tier: 'LOVE' }]);

    expect(yoursFirst(['Ghost', 'Architects (UK)'], keys)).toEqual(['Architects (UK)', 'Ghost']);
  });

  it('ranks a bare name, with no tier, as followed', () => {
    // Callers that only know the name still get their acts listed first, just
    // behind anything with a stronger tier.
    const keys = followedKeys(['Ghost', { name: 'Opeth', tier: 'LIKE' }]);

    expect(yoursFirst(['Ghost', 'Mgła', 'Opeth'], keys)).toEqual(['Opeth', 'Ghost', 'Mgła']);
  });

  it('keeps the stronger tier when two wishlist spellings meet on one name', () => {
    // Listed weaker first on purpose: the later, stronger row must still win.
    const keys = followedKeys([
      { name: 'Architects (UK)', tier: 'FOLLOW' },
      { name: 'Architects', tier: 'LOVE' },
      { name: 'Opeth', tier: 'LIKE' },
    ]);

    expect(yoursFirst(['Opeth', 'Architects'], keys)).toEqual(['Architects', 'Opeth']);
  });

  it('leaves the bill as it is when you follow nobody on it', () => {
    const bill = ['Ghost', 'Opeth'];

    expect(yoursFirst(bill, followedKeys([]))).toBe(bill);
  });
});

describe('showCard with your acts on the bill', () => {
  it('lists your acts first in each section, by tier, and the rest in bill order', () => {
    const html = showCard({
      title: 'Copenhell 2027',
      newActs: ['Amenra', 'Gojira'],
      keptActs: ['Baroness', 'Ghost', 'Mgła', 'Opeth'],
      yourActs: [{ name: 'Ghost', tier: 'FOLLOW' }, { name: 'Opeth', tier: 'LOVE' }, { name: 'Gojira', tier: 'LIKE' }],
    });

    expect(isAscending(lineupOrderIn(html, ['Gojira', 'Amenra']))).toBe(true);
    expect(isAscending(lineupOrderIn(html, ['Opeth', 'Ghost', 'Baroness', 'Mgła']))).toBe(true);
  });

  it('never counts an act you follow away in "and N more" on a long bill', () => {
    // The screenshot on THO-1070: a followed band sat past the cut, unnamed.
    const lineupFiller = Array.from({ length: 45 }, (_, i) => `Act ${i + 1}`);
    const html = showCard({
      title: 'Copenhell 2027',
      keptActs: [...lineupFiller, 'Opeth'],
      yourActs: [{ name: 'Opeth', tier: 'FOLLOW' }],
    });

    expect(html).toContain('★ Opeth');
    expect(html).toContain('and 6 more');
    expect(html).not.toContain('Act 40');
  });
});
