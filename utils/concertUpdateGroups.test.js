import { describe, it, expect } from 'vitest';
import { groupConcertsByBand } from './concertUpdateGroups.js';

const band = (id, name, tier = 1) => ({ id, name, tier });

// Minimal shape of what the recent-concerts query selects.
function concert(id, created_at, concert_date, bands, extra = {}) {
  return {
    id,
    name: null,
    city: 'Oslo',
    country: 'NO',
    venue: 'Rockefeller',
    concert_date: new Date(concert_date),
    url: null,
    festival: false,
    created_at: new Date(created_at),
    latitude: null,
    longitude: null,
    participating_bands: bands,
    ...extra,
  };
}

describe('groupConcertsByBand', () => {
  it('collapses a whole tour into a single group for that band', () => {
    const ghost = band(1, 'Ghost');
    const rows = [
      concert(10, '2026-01-03', '2026-03-12', [ghost]),
      concert(11, '2026-01-03', '2026-03-14', [ghost]),
      concert(12, '2026-01-03', '2026-04-30', [ghost]),
    ];

    const groups = groupConcertsByBand(rows);

    expect(groups).toHaveLength(1);
    expect(groups[0].band).toEqual(ghost);
    expect(groups[0].count).toBe(3);
  });

  it('reports the date range across the group, not the insertion order', () => {
    const ghost = band(1, 'Ghost');
    // Deliberately out of date order: the query sorts by created_at, not concert_date.
    const rows = [
      concert(10, '2026-01-03', '2026-04-30', [ghost]),
      concert(11, '2026-01-03', '2026-03-12', [ghost]),
    ];

    const [group] = groupConcertsByBand(rows);

    expect(group.first_date).toEqual(new Date('2026-03-12'));
    expect(group.last_date).toEqual(new Date('2026-04-30'));
  });

  it('lists each country once, ordered by how many shows are in it', () => {
    const ghost = band(1, 'Ghost');
    const rows = [
      concert(10, '2026-01-03', '2026-03-12', [ghost], { country: 'SE' }),
      concert(11, '2026-01-03', '2026-03-13', [ghost], { country: 'NO' }),
      concert(12, '2026-01-03', '2026-03-14', [ghost], { country: 'SE' }),
    ];

    expect(groupConcertsByBand(rows)[0].countries).toEqual(['SE', 'NO']);
  });

  it('puts the band with the most recently added concert first', () => {
    const ghost = band(1, 'Ghost');
    const opeth = band(2, 'Opeth');
    const rows = [
      concert(10, '2026-01-05', '2026-06-18', [opeth]),
      concert(11, '2026-01-03', '2026-03-12', [ghost]),
    ];

    expect(groupConcertsByBand(rows).map((g) => g.band.name)).toEqual(['Opeth', 'Ghost']);
  });

  it('is not reordered by group size, so a big tour cannot bury a newer announcement', () => {
    const ghost = band(1, 'Ghost');
    const opeth = band(2, 'Opeth');
    const rows = [
      concert(10, '2026-01-05', '2026-06-18', [opeth]),
      ...Array.from({ length: 20 }, (_, i) =>
        concert(100 + i, '2026-01-03', `2026-03-${String(i + 1).padStart(2, '0')}`, [ghost])),
    ];

    expect(groupConcertsByBand(rows)[0].band.name).toBe('Opeth');
  });

  it('stacks a festival with several wishlist bands into one group headed by all of them', () => {
    // It used to be one group per band, the same show repeated under each —
    // ten of yours on a bill was ten rows saying the same thing.
    const ghost = band(1, 'Ghost');
    const opeth = band(2, 'Opeth');
    const alcest = band(3, 'Alcest');
    const rows = [concert(10, '2026-01-03', '2026-06-18', [ghost, opeth, alcest], { festival: true })];

    const groups = groupConcertsByBand(rows);

    expect(groups).toHaveLength(1);
    expect(groups[0].bands).toEqual([ghost, opeth, alcest]);
    expect(groups[0].count).toBe(1);
  });

  it("keeps a band's own shows apart from the festival it shares with others", () => {
    const ghost = band(1, 'Ghost');
    const opeth = band(2, 'Opeth');
    const rows = [
      concert(10, '2026-01-03', '2026-03-12', [ghost]),
      concert(11, '2026-01-03', '2026-03-14', [ghost]),
      concert(12, '2026-01-03', '2026-06-18', [ghost, opeth], { festival: true }),
    ];

    const groups = groupConcertsByBand(rows);

    expect(groups.map((g) => g.bands.map((b) => b.name))).toEqual([['Ghost'], ['Ghost', 'Opeth']]);
    expect(groups.map((g) => g.count)).toEqual([2, 1]);
  });

  it('stacks a co-headline tour into one group whatever order each date lists the bands in', () => {
    const ghost = band(1, 'Ghost');
    const opeth = band(2, 'Opeth');
    const rows = [
      concert(10, '2026-01-03', '2026-03-12', [ghost, opeth]),
      concert(11, '2026-01-03', '2026-03-14', [opeth, ghost]),
    ];

    const groups = groupConcertsByBand(rows);

    expect(groups).toHaveLength(1);
    expect(groups[0].count).toBe(2);
  });

  it('still names one band for a client that only reads `band`', () => {
    const ghost = band(1, 'Ghost');
    const opeth = band(2, 'Opeth');
    const [group] = groupConcertsByBand([concert(10, '2026-01-03', '2026-06-18', [ghost, opeth])]);

    expect(group.band).toEqual(ghost);
  });

  it('keeps each group internally sorted by concert date', () => {
    const ghost = band(1, 'Ghost');
    const rows = [
      concert(10, '2026-01-03', '2026-04-30', [ghost]),
      concert(11, '2026-01-03', '2026-03-12', [ghost]),
    ];

    expect(groupConcertsByBand(rows)[0].concerts.map((c) => c.id)).toEqual([11, 10]);
  });

  it('keeps the rest of the lineup on each concert inside a group', () => {
    const ghost = band(1, 'Ghost');
    const opeth = band(2, 'Opeth');
    const rows = [concert(10, '2026-01-03', '2026-06-18', [ghost, opeth])];

    const [group] = groupConcertsByBand(rows);

    // Left whole even though the group's header names these bands: a client
    // that reads only `band` shows the rest of the lineup from here.
    expect(group.concerts[0].participating_bands).toEqual([ghost, opeth]);
  });

  it('ignores a concert that has no wishlist band on it', () => {
    expect(groupConcertsByBand([concert(10, '2026-01-03', '2026-03-12', [])])).toEqual([]);
  });

  it('caps the number of groups, but not the shows in one', () => {
    const rows = [
      ...Array.from({ length: 5 }, (_, b) => concert(b, `2026-01-0${5 - b}`, '2026-03-12', [band(b, `Band ${b}`)])),
      ...Array.from({ length: 60 }, (_, i) => concert(100 + i, '2026-01-05', new Date(Date.UTC(2026, 3, 1 + i)), [band(0, 'Band 0')])),
    ];

    const groups = groupConcertsByBand(rows, { maxGroups: 2 });

    expect(groups).toHaveLength(2);
    expect(groups[0].count).toBe(61);
    expect(groups[0].concerts).toHaveLength(61);
  });
});

describe('groupConcertsByBand and one tour whose dates list different bills (THO-1359)', () => {
  const northlane = band(1, 'Northlane');
  const vana = band(2, 'Vana');
  const cenobia = band(3, 'Cenobia');
  const night = (id, date, bands, extra = {}) =>
    concert(id, '2026-12-20', date, bands, { name: 'Northlane', ...extra });
  const names = (group) => group.bands.map((b) => b.name).sort();

  it('is one group headed by everyone on it', () => {
    const groups = groupConcertsByBand([
      night(1, '2027-04-21', [cenobia]),
      night(2, '2027-04-24', [vana, cenobia]),
      night(3, '2027-04-05', [northlane, vana, cenobia]),
      night(4, '2027-04-22', [vana]),
      night(5, '2027-04-23', [northlane, cenobia]),
    ]);

    expect(groups).toHaveLength(1);
    expect(names(groups[0])).toEqual(['Cenobia', 'Northlane', 'Vana']);
    expect(groups[0].count).toBe(5);
  });

  it('finds the tour from two shared acts when the titles say nothing', () => {
    const groups = groupConcertsByBand([
      night(1, '2027-04-21', [northlane, vana], { name: null }),
      night(2, '2027-04-22', [northlane, vana, cenobia], { name: null }),
      night(3, '2027-04-23', [vana], { name: 'Vana @ Ritz', metadata: '["Northlane","Vana"]' }),
    ]);

    expect(groups.map((g) => g.count)).toEqual([3]);
  });

  it("leaves a support band's shows with somebody else out of it", () => {
    const groups = groupConcertsByBand([
      night(1, '2027-04-21', [northlane, vana]),
      night(2, '2027-04-22', [vana]),
      night(3, '2027-05-02', [vana], { name: 'Vana' }),
      night(4, '2027-05-04', [vana], { name: 'Vana' }),
    ]);

    expect(groups.map((g) => [names(g), g.count])).toEqual([[['Northlane', 'Vana'], 2], [['Vana'], 2]]);
  });

  it('keeps two tours months apart as two', () => {
    const groups = groupConcertsByBand([
      night(1, '2027-04-21', [northlane, vana]),
      night(2, '2027-10-21', [northlane, cenobia]),
    ]);

    expect(groups).toHaveLength(2);
  });

  it('does not join a tour through a festival, flagged or only as long as one', () => {
    const longBill = JSON.stringify(['Northlane', 'Vana', 'A1', 'B2', 'C3', 'D4', 'E5']);
    const groups = groupConcertsByBand([
      night(1, '2027-04-21', [northlane, vana]),
      night(2, '2027-04-25', [northlane, vana, cenobia], { festival: true }),
      night(3, '2027-04-26', [northlane], { metadata: longBill }),
    ]);

    expect(groups).toHaveLength(3);
  });

  it('does not read a promoter or a generic title as an act', () => {
    const promoted = '["Live Nation","Winiary Bookings"]';
    const groups = groupConcertsByBand([
      night(1, '2027-04-21', [vana], { name: 'Club Night', metadata: promoted }),
      night(2, '2027-04-22', [cenobia], { name: 'Club Night', metadata: promoted }),
    ]);

    expect(groups).toHaveLength(2);
  });

  it('keeps a festival and a later tour with the same bands out of the tour', () => {
    const groups = groupConcertsByBand([
      night(1, '2027-04-21', [northlane]),
      night(2, '2027-04-22', [vana]),
      night(3, '2027-07-01', [northlane, vana], { festival: true, name: 'Some Fest' }),
      night(4, '2027-10-21', [northlane]),
      night(5, '2027-10-22', [vana]),
    ]);

    expect(groups.map((g) => g.concerts.map((c) => c.id)).sort()).toEqual([[1, 2], [3], [4, 5]]);
    expect(new Set(groups.map((g) => g.key)).size).toBe(3);
  });

  it("keeps one headliner's back-to-back tours apart, and gives a date alone to the nearer", () => {
    const loathe = band(4, 'Loathe');
    const groups = groupConcertsByBand([
      night(1, '2027-04-21', [northlane, vana]),
      night(2, '2027-04-24', [northlane, vana]),
      night(3, '2027-04-26', [northlane]),
      night(4, '2027-05-15', [northlane, loathe]),
      night(5, '2027-05-20', [northlane, loathe]),
    ]);

    expect(groups.map((g) => g.concerts.map((c) => c.id)).sort()).toEqual([[1, 2, 3], [4, 5]]);
  });

  it("does not take the support's own listing of a tour date for a headliner", () => {
    const groups = groupConcertsByBand([
      night(1, '2027-04-21', [northlane, vana]),
      night(2, '2027-04-22', [northlane, vana], { name: 'Vana' }),
      night(3, '2027-05-10', [vana], { name: 'Vana' }),
      night(4, '2027-05-12', [vana], { name: 'Vana' }),
    ]);

    expect(groups.map((g) => g.count)).toEqual([2, 2]);
  });

  it('reads the band out of a "Band @ Venue" title', () => {
    const groups = groupConcertsByBand([
      night(1, '2027-04-21', [northlane], { name: 'Northlane @ Garage' }),
      night(2, '2027-04-22', [vana], { name: 'Northlane at Ritz' }),
      night(3, '2027-04-23', [northlane, vana, cenobia], { name: 'Northlane @ Koko' }),
    ]);

    expect(groups.map((g) => g.count)).toEqual([3]);
  });

  it('joins dates up to 30 days apart and no further', () => {
    const joined = (date) => groupConcertsByBand([
      night(1, '2027-04-01', [northlane, vana]), night(2, date, [northlane, vana, cenobia]),
    ]).length === 1;

    expect(joined('2027-05-01')).toBe(true);
    expect(joined('2027-05-02')).toBe(false);
  });

  it('keeps two headliners apart who take the same supports out, dates mixed or not', () => {
    const architects = (id, date) => night(id, date, [vana, cenobia], {
      name: 'Architects', metadata: '["Architects","Vana","Cenobia"]',
    });
    const groups = groupConcertsByBand([
      night(1, '2027-04-21', [northlane, vana, cenobia]),
      architects(2, '2027-04-23'),
      night(3, '2027-04-25', [northlane, vana, cenobia]),
      architects(4, '2027-05-05'),
    ]);

    expect(groups.map((g) => g.concerts.map((c) => c.id)).sort()).toEqual([[1, 3], [2, 4]]);
  });

  it('finds a tour whose headliner you do not follow, from its title', () => {
    const groups = groupConcertsByBand([
      night(1, '2027-04-21', [vana], { name: 'Architects' }),
      night(2, '2027-04-22', [vana, cenobia], { name: 'Architects', metadata: '["Architects"]' }),
      night(3, '2027-04-23', [cenobia], { name: 'Architects' }),
    ]);

    expect(groups.map((g) => g.count)).toEqual([3]);
  });

  it('chains dates by when they are played, not by the order they arrive in', () => {
    const groups = groupConcertsByBand([
      night(1, '2027-04-01', [northlane, vana]),
      night(2, '2027-05-20', [northlane, vana, cenobia]),
      night(3, '2027-04-25', [northlane, vana]),
    ]);

    expect(groups.map((g) => g.count)).toEqual([3]);
  });

  it('joins a tour with six on the bill', () => {
    const six = JSON.stringify(['Northlane', 'Vana', 'A1', 'B2', 'C3', 'D4']);
    const groups = groupConcertsByBand([
      night(1, '2027-04-21', [northlane, vana]),
      night(2, '2027-04-22', [vana], { metadata: six }),
    ]);

    expect(groups.map((g) => g.count)).toEqual([2]);
  });

  it('is headed by the band on most dates, and takes a show with no date yet', () => {
    const groups = groupConcertsByBand([
      night(1, '2027-04-21', [vana, northlane]),
      night(2, '2027-04-22', [northlane]),
      { ...night(3, '2027-04-22', [cenobia]), concert_date: null },
    ]);

    expect(groups.map((g) => g.bands.map((b) => b.name))).toEqual([['Northlane', 'Vana'], ['Cenobia']]);
  });

  it('keeps dates titled after a headliner no lineup lists out of the tour', () => {
    for (const name of ['Architects', 'Architects @ Koko', 'Slam Dunk Festival']) {
      const groups = groupConcertsByBand([
        night(1, '2027-04-21', [northlane, vana, cenobia]),
        night(2, '2027-04-22', [northlane, vana]),
        night(3, '2027-05-05', [northlane], { name }),
        night(4, '2027-05-06', [vana, cenobia], { name }),
      ]);

      expect(groups.map((g) => g.concerts.map((c) => c.id)).sort()).toEqual([[1, 2], [3], [4]]);
    }
  });

  it('reads the band out of a tour title, and a band with " at " in its name', () => {
    const panic = band(9, 'Panic! At The Disco');
    const count = (rows) => groupConcertsByBand(rows).map((g) => g.count);

    expect(count([
      night(1, '2027-04-21', [northlane], { name: 'Northlane - Mirror Tour Glasgow' }),
      night(2, '2027-04-22', [northlane, vana], { name: 'Northlane - Mirror Tour Leeds' }),
      night(3, '2027-04-23', [northlane, vana, cenobia], { name: 'Northlane - Mirror Tour London' }),
    ])).toEqual([3]);
    expect(count([
      night(1, '2027-04-21', [panic, vana], { name: panic.name }),
      night(2, '2027-04-22', [vana], { name: panic.name }),
    ])).toEqual([2]);
  });

  it("leaves a headliner's lone date months later out of the tour", () => {
    const groups = groupConcertsByBand([
      night(1, '2027-04-21', [northlane, vana]),
      night(2, '2027-04-22', [northlane, vana, cenobia]),
      night(3, '2027-10-21', [northlane]),
    ]);

    expect(groups.map((g) => g.count).sort()).toEqual([1, 2]);
  });

  it('joins a date titled after a support when the headliner is on either bill', () => {
    const titled = (id, date, bands, name) => night(id, date, bands, { name });
    // Vana is on the tour's bill, though Northlane is not on this one.
    expect(groupConcertsByBand([
      titled(1, '2027-04-21', [northlane, vana, cenobia], 'Northlane'),
      titled(2, '2027-04-22', [vana, cenobia], 'Vana'),
    ])).toHaveLength(1);
    expect(groupConcertsByBand([
      titled(1, '2027-04-21', [vana, cenobia], 'Vana'),
      titled(2, '2027-04-22', [northlane, vana, cenobia], 'Northlane'),
    ])).toHaveLength(1);
  });

  it('does not count a title no bill lists as a shared act', () => {
    expect(groupConcertsByBand([
      night(1, '2027-04-21', [vana], { name: 'Club Night' }),
      night(2, '2027-04-22', [vana, cenobia], { name: 'Club Night' }),
    ])).toHaveLength(2);
  });

  it('joins dates sharing a title that no lineup lists', () => {
    for (const name of ['EU/UK 2027', 'Architects', 'Architects @ Hall']) {
      const titled = (id, date, bands) => night(id, date, bands, { name: name.endsWith('Hall') ? `${name} ${id}` : name });
      expect(groupConcertsByBand([
        titled(1, '2027-04-21', [northlane, vana, cenobia]),
        titled(2, '2027-04-22', [northlane, vana]),
        titled(3, '2027-04-24', [vana, cenobia]),
      ])).toHaveLength(1);
    }
  });

  it('reads the headliner out of a tour title on a date linked only to a support', () => {
    const name = 'Northlane: EU/UK 2027';
    expect(groupConcertsByBand([
      night(1, '2027-04-05', [northlane, vana, cenobia], { name }),
      night(2, '2027-04-21', [cenobia], { name }),
      night(3, '2027-04-23', [vana], { name }),
    ])).toHaveLength(1);
  });

  it('does not read a band out of the middle of a word', () => {
    const hell = band(8, 'Hell');
    expect(groupConcertsByBand([
      night(1, '2027-04-21', [hell, vana], { name: 'Hell' }),
      night(2, '2027-04-23', [vana], { name: 'Hellraiser Weekender' }),
    ])).toHaveLength(2);
  });

  it("does not let a support's own listing, or an untitled one, join two headliners' tours", () => {
    for (const name of ['Vana @ Koko', null]) {
      const groups = groupConcertsByBand([
        night(1, '2027-04-21', [northlane, vana, cenobia]),
        night(2, '2027-04-23', [vana, cenobia], { name }),
        ...['2027-05-05', '2027-05-07'].map((date, i) => night(3 + i, date, [vana, cenobia], {
          name: 'Architects', metadata: '["Architects","Vana","Cenobia"]',
        })),
      ]);

      expect(groups.map((g) => g.concerts.map((c) => c.id)).sort()).toEqual([[1, 2], [3, 4]]);
    }
  });

  it("gives a date titled after a support to the headliner on its bill, in any order", () => {
    const architects = band(5, 'Architects');
    const rows = [
      night(1, '2027-04-05', [northlane, vana, cenobia], { name: 'Northlane @ Garage' }),
      night(2, '2027-04-08', [northlane, vana, cenobia], { name: 'Northlane @ Stylus' }),
      night(3, '2027-04-20', [architects, vana, cenobia], { name: 'Vana @ Bataclan' }),
      night(4, '2027-04-22', [architects, vana, cenobia], { name: 'Architects @ Columbiahalle' }),
    ];
    const ordersOf = (list) => (list.length < 2 ? [list]
      : list.flatMap((row, i) => ordersOf(list.filter((_, j) => j !== i)).map((rest) => [row, ...rest])));

    for (const name of ['Vana @ Bataclan', null]) {
      for (const order of ordersOf(rows.map((row) => (row.id === 3 ? { ...row, name } : row)))) {
        expect(groupConcertsByBand(order).map((g) => g.concerts.map((c) => c.id)).sort()).toEqual([[1, 2], [3, 4]]);
      }
    }
  });

  it('keeps dates with titles of their own on a tour that a third date ties together', () => {
    expect(groupConcertsByBand([
      night(1, '2027-04-05', [northlane, vana], { name: 'Mirror Tour Leeds' }),
      night(2, '2027-04-08', [northlane, vana, cenobia]),
      night(3, '2027-04-10', [northlane, vana], { name: 'Mirror Tour Paris' }),
    ])).toHaveLength(1);
  });

  it('names no headliner when a tour is titled after two acts equally', () => {
    const groups = groupConcertsByBand([
      night(1, '2027-04-21', [northlane, vana], { name: 'Vana' }),
      night(2, '2027-04-22', [northlane, vana]),
      night(3, '2027-05-10', [vana], { name: 'Vana' }),
    ]);

    expect(groups.map((g) => g.concerts.map((c) => c.id)).sort()).toEqual([[1, 2], [3]]);
  });

  it('does not take two shows with no date for one tour', () => {
    const undated = (id, bands) => ({ ...night(id, '2027-04-21', bands), concert_date: null });
    expect(groupConcertsByBand([
      undated(1, [northlane, vana]), undated(2, [northlane, vana, cenobia]),
    ])).toHaveLength(2);
  });

  it('uses the shows alongside to find a tour, and lists none of them', () => {
    const [group, ...others] = groupConcertsByBand(
      [night(1, '2027-04-21', [cenobia]), night(2, '2027-04-23', [vana])],
      { alongside: [night(3, '2027-04-10', [northlane, vana, cenobia]), night(4, '2027-08-10', [northlane])] },
    );

    expect(others).toEqual([]);
    expect(group.concerts.map((c) => c.id)).toEqual([1, 2]);
    expect(group).toMatchObject({ count: 2, first_date: new Date('2027-04-21') });
  });

  it('keeps a headliner nobody lists off a tour that shares its supports, before or after it', () => {
    for (const date of ['2027-04-13', '2027-05-10']) {
      const groups = groupConcertsByBand([
        night(1, date, [vana, cenobia], { name: 'Northlane' }),
        night(2, '2027-04-28', [vana], { name: 'Vana @ Koko', metadata: '["Architects","Vana","Cenobia"]' }),
        night(3, '2027-04-30', [vana, cenobia], { name: 'Architects' }),
      ]);

      expect(groups.map((g) => g.concerts.map((c) => c.id)).sort()).toEqual([[1], [2, 3]]);
    }
  });

  // Two headliners out with the same supports, and a third date that names
  // neither in its title.
  const between = (dates, third, extra) => {
    const architects = band(5, 'Architects');
    const rows = [
      night(1, dates[0], [northlane, vana, cenobia]),
      night(2, dates[1], [architects, vana, cenobia], { name: 'Architects' }),
      night(3, dates[2], third === 'architects' ? [architects, vana, cenobia] : [vana, cenobia], extra),
    ];
    return [rows, [...rows].reverse(), [rows[1], rows[0], rows[2]], [rows[2], rows[1], rows[0]]]
      .map((order) => groupConcertsByBand(order).map((g) => g.concerts.map((c) => c.id).sort()).sort());
  };

  it('puts a date with the tour it shares most acts with, though the other is nearer', () => {
    for (const groups of between(['2027-04-10', '2027-04-25', '2027-04-11'], 'architects', { name: 'Vana @ Koko' })) {
      expect(groups).toEqual([[1], [2, 3]]);
    }
  });

  it('puts a date that fits two tours with the nearer', () => {
    for (const groups of between(['2027-04-10', '2027-04-25', '2027-04-23'], 'neither', { name: null })) {
      expect(groups).toEqual([[1], [2, 3]]);
    }
  });

  it('settles a tie the same way whatever order the shows arrive in', () => {
    for (const groups of between(['2027-04-10', '2027-04-10', '2027-04-12'], 'neither', { name: null })) {
      expect(groups).toEqual([[1, 3], [2]]);
    }
  });

  it('keeps two headliners apart whom no lineup lists', () => {
    const loathe = band(4, 'Loathe');
    expect(groupConcertsByBand([
      night(1, '2027-04-21', [vana, cenobia], { name: 'Northlane' }),
      night(2, '2027-04-25', [vana, cenobia, loathe], { name: 'Architects' }),
    ])).toHaveLength(2);
  });
});
