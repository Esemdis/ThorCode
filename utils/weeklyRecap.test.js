import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import { installFakePrisma } from '../test/routeApp.js';

const prisma = installFakePrisma({
  concert: { findMany: vi.fn() },
  wishlist: { findMany: vi.fn() },
  notificationSubscription: { findMany: vi.fn() },
  band: { findMany: vi.fn() },
});

// This file's own copies — it is CommonJS and loads them through Node's
// require, which an ESM import would not share.
const require = createRequire(import.meta.url);
const axios = require('axios');
const lastfm = require('./lastfm.js');
const { weekBounds, summarizeWeek, weeklyRecap, sendWeeklyRecaps } = require('./weeklyRecap.js');

const iso = (b) => [b.start.toISOString(), b.end.toISOString()];

beforeEach(() => {
  vi.restoreAllMocks();
  prisma.concert.findMany.mockReset().mockResolvedValue([]);
  prisma.wishlist.findMany.mockReset().mockResolvedValue([]);
  prisma.notificationSubscription.findMany.mockReset().mockResolvedValue([]);
  prisma.band.findMany.mockReset().mockResolvedValue([]);
});

describe('weekBounds', () => {
  it("runs Monday to Monday on the viewer's clock, not the server's", () => {
    // Sunday 4 October 2026, midday. Stockholm is two hours ahead of UTC.
    const week = weekBounds(new Date('2026-10-04T12:00:00Z'), 'Europe/Stockholm');

    expect(iso(week)).toEqual(['2026-09-27T22:00:00.000Z', '2026-10-04T22:00:00.000Z']);
    expect(week).toMatchObject({ first_day: '2026-09-28', last_day: '2026-10-04', year: 2026, week: 40 });
  });

  it('counts half past midnight on a Monday into the new week', () => {
    // Still Sunday in UTC. Read on the server's clock, a show added now
    // landed in the week before.
    const week = weekBounds(new Date('2026-10-04T22:30:00Z'), 'Europe/Stockholm');

    expect(week.first_day).toBe('2026-10-05');
    expect(week.week).toBe(41);
  });

  it('steps back whole weeks', () => {
    const week = weekBounds(new Date('2026-10-04T12:00:00Z'), 'Europe/Stockholm', 1);

    expect(iso(week)).toEqual(['2026-09-20T22:00:00.000Z', '2026-09-27T22:00:00.000Z']);
    expect(week.week).toBe(39);
  });

  it('keeps a week that the clocks change in to its two midnights', () => {
    // Summer time ends on Sunday 25 October, so that week is 169 hours long
    // and starts and ends at different offsets from UTC.
    const autumn = weekBounds(new Date('2026-10-21T12:00:00Z'), 'Europe/Stockholm');
    expect(iso(autumn)).toEqual(['2026-10-18T22:00:00.000Z', '2026-10-25T23:00:00.000Z']);

    const spring = weekBounds(new Date('2026-03-25T12:00:00Z'), 'Europe/Stockholm');
    expect(iso(spring)).toEqual(['2026-03-22T23:00:00.000Z', '2026-03-29T22:00:00.000Z']);
  });

  it('numbers weeks as ISO 8601 does, across the turn of the year', () => {
    // 2026 starts on a Thursday, so it has a week 53, and that week holds
    // New Year's Day 2027.
    const week = weekBounds(new Date('2027-01-01T12:00:00Z'), 'UTC');

    expect(week).toMatchObject({ first_day: '2026-12-28', last_day: '2027-01-03', year: 2026, week: 53 });
  });
});

describe('summarizeWeek', () => {
  const ghost = { id: 1, name: 'Ghost', tier: 'LOVE' };
  const opeth = { id: 2, name: 'Opeth', tier: 'LIKE' };
  const tool = { id: 3, name: 'Tool', tier: 'FOLLOW' };
  let next = 0;
  const show = (city, country, concert_date, bands, extra = {}) => ({
    id: ++next, city, country, venue: `${city} Arena`, name: null,
    concert_date: concert_date && new Date(concert_date), participating_bands: bands, ...extra,
  });

  it('counts a festival once in its town, and once for each of your bands on it', () => {
    const recap = summarizeWeek([
      show('Sölvesborg', 'SE', '2027-06-05', [tool, ghost, opeth], { name: 'Sweden Rock 2027', festival: true, url: 'https://www.songkick.com/festivals/1-sweden-rock' }),
      show('Stockholm', 'SE', '2027-03-12', [ghost]),
      show('Stockholm', 'SE', '2027-03-13', [ghost]),
      show('Berlin', 'DE', '2027-03-20', [opeth]),
    ]);

    expect(recap.total).toBe(4);
    expect(recap.country_count).toBe(2);
    expect(recap.cities.map((c) => [c.city, c.country, c.count])).toEqual([
      ['Stockholm', 'SE', 2], ['Berlin', 'DE', 1], ['Sölvesborg', 'SE', 1],
    ]);
    expect(recap.cities[2].concerts).toEqual([{
      id: expect.any(Number), concert_date: new Date('2027-06-05'), name: 'Sweden Rock 2027', venue: 'Sölvesborg Arena',
      festival: true, url: 'https://www.songkick.com/festivals/1-sweden-rock', bands: [ghost, opeth, tool],
    }]);
    expect(recap.bands.map((b) => [b.name, b.count, b.tier])).toEqual([
      ['Ghost', 3, 'LOVE'], ['Opeth', 2, 'LIKE'], ['Tool', 1, 'FOLLOW'],
    ]);
  });

  it("lists a city's shows soonest first, with those not dated yet last", () => {
    const recap = summarizeWeek([
      show('Stockholm', 'SE', null, [ghost]),
      show('Stockholm', 'SE', '2027-05-01', [ghost]),
      show('Stockholm', 'SE', '2027-03-01', [ghost]),
    ]);

    expect(recap.cities[0].concerts.map((c) => c.concert_date)).toEqual([
      new Date('2027-03-01'), new Date('2027-05-01'), null,
    ]);
  });

  it('keeps two cities of one name in different countries apart', () => {
    const recap = summarizeWeek([
      show('London', 'GB', '2027-04-01', [ghost]),
      show('London', 'CA', '2027-04-02', [ghost]),
    ]);

    expect(recap.cities.map((c) => c.country).sort()).toEqual(['CA', 'GB']);
  });

  it('files shows with no city under one Unknown', () => {
    const recap = summarizeWeek([
      show('', '', '2027-04-01', [ghost]),
      show(null, null, '2027-04-02', [ghost]),
    ]);

    expect(recap.cities.map((c) => [c.city, c.country, c.count])).toEqual([[null, null, 2]]);
    expect(recap.country_count).toBe(0);
  });
});

describe('weeklyRecap', () => {
  const row = (id, city, country, concert_date, created_at, bands = [{ band_rel: { id: 1, name: 'Ghost' } }]) => ({
    id, city, country, bands,
    concert_date: concert_date && new Date(concert_date),
    created_at: new Date(created_at),
  });
  const NOW = new Date('2026-10-04T12:00:00Z');

  it("asks only for this week's shows by the wishlist's bands, leaving setlist.fm's out", async () => {
    await weeklyRecap([{ band_id: 1, tier: 'LOVE' }, { band_id: 2, tier: 'LIKE' }], { now: NOW, timeZone: 'Europe/Stockholm' });

    const { where, select } = prisma.concert.findMany.mock.calls[0][0];
    expect(where.created_at).toEqual({ gte: new Date('2026-09-27T22:00:00Z'), lt: new Date('2026-10-04T22:00:00Z') });
    expect(where.bands).toEqual({ some: { band: { in: [1, 2] } } });
    expect(where.OR).toEqual([{ source: null }, { source: { not: 'setlistfm' } }]);
    // Everyone linked is read; only the wishlist's bands are counted.
    expect(select.bands.where).toBeUndefined();
  });

  it('leaves out a show that had already happened when it was added', async () => {
    prisma.concert.findMany.mockResolvedValue([
      row(1, 'Stockholm', 'SE', '2027-03-12', '2026-10-01T10:00:00Z'),
      // Brought in from someone's history: created this week, played in 2019.
      row(2, 'Linköping', 'SE', '2019-05-01', '2026-10-01T10:00:00Z'),
      // Added on the day it is played, which is still news.
      row(3, 'Oslo', 'NO', '2026-10-02T00:00:00Z', '2026-10-02T15:00:00Z'),
      // Not dated yet.
      row(4, 'Copenhagen', 'DK', null, '2026-10-03T10:00:00Z'),
    ]);

    const recap = await weeklyRecap([{ band_id: 1, tier: 'LOVE' }], { now: NOW, timeZone: 'Europe/Stockholm' });

    expect(recap.total).toBe(3);
    expect(recap.cities.map((c) => c.city).sort()).toEqual(['Copenhagen', 'Oslo', 'Stockholm']);
    expect(recap.bands).toEqual([{ id: 1, name: 'Ghost', tier: 'LOVE', count: 3 }]);
    expect(recap).toMatchObject({ week: 40, first_day: '2026-09-28', time_zone: 'Europe/Stockholm' });
  });

  it('does not ask at all for a wishlist with no bands', async () => {
    const recap = await weeklyRecap([], { now: NOW, timeZone: 'UTC' });

    expect(prisma.concert.findMany).not.toHaveBeenCalled();
    expect(recap.total).toBe(0);
  });
});

describe('sendWeeklyRecaps', () => {
  const wishlist = (id, settings, webhook = `https://discord.example/${id}`) => ({
    id, discord_webhook: webhook, user_rel: { settings }, bands: [{ band_id: 1, tier: 'LOVE' }],
  });
  const ADDED = [{
    id: 1, city: 'Stockholm', country: 'SE', concert_date: new Date('2027-03-12'), created_at: new Date('2026-09-30T10:00:00Z'),
    bands: [{ band_rel: { id: 1, name: 'Ghost' } }],
  }];
  // Monday 5 October, 09:00 UTC: the cron's default hour.
  const MONDAY = new Date('2026-10-05T09:00:00Z');

  it('posts last week to those who turned it on, and to nobody else', async () => {
    prisma.wishlist.findMany.mockResolvedValue([
      wishlist(1, { weeklyRecap: true, timeZone: 'Europe/Stockholm' }),
      wishlist(2, { weeklyRecap: false }),
      wishlist(3, null),
    ]);
    prisma.concert.findMany.mockResolvedValue(ADDED);
    const post = vi.spyOn(axios, 'post').mockResolvedValue({ status: 204 });

    const result = await sendWeeklyRecaps(MONDAY);

    expect(result).toEqual({ sent: 1, failed: 0, quiet: 0 });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toBe('https://discord.example/1');
    expect(post.mock.calls[0][1].embeds[0].title).toBe('Week 40: 1 new concert');
    // The week that ended at midnight on the owner's clock.
    expect(prisma.concert.findMany.mock.calls[0][0].where.created_at)
      .toEqual({ gte: new Date('2026-09-27T22:00:00Z'), lt: new Date('2026-10-04T22:00:00Z') });
  });

  it('only reads wishlists with a webhook', async () => {
    await sendWeeklyRecaps(MONDAY);

    expect(prisma.wishlist.findMany.mock.calls[0][0].where).toEqual({ discord_webhook: { not: null } });
  });

  it('stays quiet about a week with nothing in it', async () => {
    prisma.wishlist.findMany.mockResolvedValue([wishlist(1, { weeklyRecap: true, timeZone: 'Europe/Stockholm' })]);
    const post = vi.spyOn(axios, 'post');

    const result = await sendWeeklyRecaps(MONDAY);

    expect(result).toEqual({ sent: 0, failed: 0, quiet: 1 });
    expect(post).not.toHaveBeenCalled();
  });

  it('reads a zone it does not know as UTC rather than giving up', async () => {
    prisma.wishlist.findMany.mockResolvedValue([wishlist(1, { weeklyRecap: true, timeZone: 'Mars/Olympus_Mons' })]);
    prisma.concert.findMany.mockResolvedValue(ADDED);
    vi.spyOn(axios, 'post').mockResolvedValue({ status: 204 });

    await sendWeeklyRecaps(MONDAY);

    expect(prisma.concert.findMany.mock.calls[0][0].where.created_at)
      .toEqual({ gte: new Date('2026-09-28T00:00:00Z'), lt: new Date('2026-10-05T00:00:00Z') });
  });

  it('carries on past a webhook Discord refuses', async () => {
    prisma.wishlist.findMany.mockResolvedValue([
      wishlist(1, { weeklyRecap: true }),
      wishlist(2, { weeklyRecap: true }),
    ]);
    prisma.concert.findMany.mockResolvedValue(ADDED);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(axios, 'post')
      .mockRejectedValueOnce(Object.assign(new Error('Not Found'), { response: { status: 404 } }))
      .mockResolvedValueOnce({ status: 204 });

    const result = await sendWeeklyRecaps(MONDAY);

    expect(result).toEqual({ sent: 1, failed: 1, quiet: 0 });
  });

  it('one wishlist whose recap cannot be read is counted as failed and the next is still posted', async () => {
    // The read sat outside the try that guarded the post, so one throw ended
    // the loop and every wishlist after it missed its Monday post.
    prisma.wishlist.findMany.mockResolvedValue([
      wishlist(1, { weeklyRecap: true }),
      wishlist(2, { weeklyRecap: true }),
    ]);
    prisma.concert.findMany
      .mockRejectedValueOnce(new Error('Connection terminated unexpectedly'))
      .mockResolvedValue(ADDED);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const post = vi.spyOn(axios, 'post').mockResolvedValue({ status: 204 });

    const result = await sendWeeklyRecaps(MONDAY);

    expect(result).toEqual({ sent: 1, failed: 1, quiet: 0 });
    expect(post.mock.calls.map(([url]) => url)).toEqual(['https://discord.example/2']);
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('wishlist 1'), 'Connection terminated unexpectedly');
  });
});

describe('similar bands near you', () => {
  const NOW = new Date('2026-10-04T12:00:00Z');
  const refs = [{ band_id: 1, tier: 'LOVE' }];
  const show = (id, name, created = '2026-10-01T10:00:00Z', date = '2027-03-12') => ({
    id, city: 'Stockholm', country: 'SE', concert_date: new Date(date), created_at: new Date(created),
    bands: [{ band_rel: { id: id + 10, name } }],
  });
  const run = () => weeklyRecap(refs, { now: NOW, timeZone: 'UTC', similarFor: 'user-1' });

  beforeEach(() => {
    process.env.LASTFM_API_KEY = 'k';
    prisma.notificationSubscription.findMany.mockResolvedValue([{ city_id: 7 }]);
    prisma.band.findMany.mockResolvedValue([{ id: 1, name: 'Ghost', MBID: null }]);
    vi.spyOn(lastfm, 'getRelated').mockResolvedValue({ related: [{ name: 'Mercyful Fate' }] });
  });

  it('lists related bands playing a watched city, leaving out the unrelated and the already-past', async () => {
    prisma.concert.findMany
      .mockResolvedValueOnce([]) // the wishlist's own bands
      .mockResolvedValueOnce([
        show(1, 'Mercyful Fate'), show(2, 'Some Other Band'), show(3, 'Mercyful Fate', '2026-10-01T10:00:00Z', '2019-01-01'),
      ]);

    const recap = await run();

    expect(recap.total).toBe(0);
    expect(recap.similar.total).toBe(1);
    expect(recap.similar.cities[0]).toMatchObject({ city: 'Stockholm', count: 1 });
    const { where } = prisma.concert.findMany.mock.calls[1][0];
    expect(where.city_id).toEqual({ in: [7] });
    expect(where.bands.none).toEqual({ band: { in: [1] } });
    expect(prisma.notificationSubscription.findMany.mock.calls[0][0].where)
      .toEqual({ user_id: 'user-1', band_id: null, city_id: { not: null } });
  });

  it('has no section without watched cities, and the tab never asks', async () => {
    prisma.notificationSubscription.findMany.mockResolvedValue([]);
    expect((await run()).similar).toBeUndefined();

    await weeklyRecap(refs, { now: NOW, timeZone: 'UTC' });
    expect(prisma.notificationSubscription.findMany).toHaveBeenCalledTimes(1);
  });

  it('carries on when Last.fm fails for a band', async () => {
    prisma.concert.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([show(1, 'Mercyful Fate')]);
    lastfm.getRelated.mockRejectedValue(new Error('timeout'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    expect((await run()).similar).toBeUndefined();
  });

  it('posts a week that holds only a similar band, and still skips an empty one', async () => {
    prisma.wishlist.findMany.mockResolvedValue([{
      id: 1, user_id: 'user-1', discord_webhook: 'https://discord.example/1',
      user_rel: { settings: { weeklyRecap: true } }, bands: refs,
    }]);
    prisma.concert.findMany.mockImplementation(async ({ where }) =>
      where.city_id ? [show(1, 'Mercyful Fate')] : []);
    const post = vi.spyOn(axios, 'post').mockResolvedValue({ status: 204 });

    expect(await sendWeeklyRecaps(new Date('2026-10-05T09:00:00Z'))).toEqual({ sent: 1, failed: 0, quiet: 0 });
    expect(post.mock.calls[0][1].embeds[0].title).toBe('Week 40: similar bands near you');

    prisma.concert.findMany.mockResolvedValue([]);
    expect(await sendWeeklyRecaps(new Date('2026-10-05T09:00:00Z'))).toEqual({ sent: 0, failed: 0, quiet: 1 });
  });
});

describe('a night stored as two rows (THO-1362)', () => {
  const NOW_1362 = new Date('2026-12-27T12:00:00Z');
  const ref = (id, name) => ({ band_rel: { id, name } });
  const manchesterNight = (id, bands, over = {}) => ({
    id, name: 'Northlane', venue: `Room ${id}`, city: 'Manchester', country: 'GB', latitude: '53.474', longitude: '-2.241',
    source: 'bandsintown', metadata: null, festival: false, url: null,
    concert_date: new Date('2027-04-22T19:00:00Z'), created_at: new Date('2026-12-22T10:00:00Z'), bands, ...over,
  });
  const vana = ref(2, 'Vana');
  const northlane = ref(1, 'Northlane');
  const refs = [{ band_id: 1, tier: 'LIKE' }, { band_id: 2, tier: 'LOVE' }];

  it('counts once, for every band on either row', async () => {
    prisma.concert.findMany.mockResolvedValue([manchesterNight(1, [vana]), manchesterNight(2, [northlane])]);

    const recap = await weeklyRecap(refs, { now: NOW_1362, timeZone: 'UTC' });

    expect(recap.total).toBe(1);
    expect(recap.cities[0]).toMatchObject({ city: 'Manchester', count: 1 });
    expect(recap.bands.map((b) => [b.name, b.tier, b.count])).toEqual([['Northlane', 'LIKE', 1], ['Vana', 'LOVE', 1]]);
    // What the fold goes by has to be read, or it finds nothing.
    expect(prisma.concert.findMany.mock.calls[0][0].select)
      .toMatchObject({ metadata: true, source: true, sources: true, latitude: true, longitude: true });
  });

  it('still counts two nights, and two shows in one city on one night', async () => {
    prisma.concert.findMany.mockResolvedValue([
      manchesterNight(1, [northlane]),
      manchesterNight(2, [northlane], { concert_date: new Date('2027-04-23T19:00:00Z') }),
      manchesterNight(3, [vana], { name: 'Vana' }),
    ]);

    expect((await weeklyRecap(refs, { now: NOW_1362, timeZone: 'UTC' })).total).toBe(3);
  });

  it('counts two nights in one room when one site listed both', async () => {
    const room = { venue: 'Academy' };
    prisma.concert.findMany.mockResolvedValue([
      manchesterNight(1, [northlane], { ...room, source: 'songkick', sources: ['songkick', 'bandsintown'] }),
      manchesterNight(2, [northlane], { ...room, sources: ['bandsintown'], concert_date: new Date('2027-04-23T19:00:00Z') }),
    ]);

    expect((await weeklyRecap(refs, { now: NOW_1362, timeZone: 'UTC' })).total).toBe(2);
  });

  const watchingACity = (related) => {
    process.env.LASTFM_API_KEY = 'k';
    prisma.notificationSubscription.findMany.mockResolvedValue([{ city_id: 7 }]);
    prisma.band.findMany.mockResolvedValue([{ id: 9, name: 'Ghost', MBID: null }]);
    vi.spyOn(lastfm, 'getRelated').mockResolvedValue({ related: related.map((name) => ({ name })) });
  };

  it('is not in the similar section when the recap already has it under its other row', async () => {
    watchingACity(['Vana']);
    prisma.concert.findMany.mockResolvedValueOnce([manchesterNight(1, [northlane], { metadata: '["Northlane","Vana"]' })])
      .mockResolvedValueOnce([
        manchesterNight(2, [vana], { name: 'Vana @ Room 2' }),
        manchesterNight(3, [vana], { name: 'Vana', concert_date: new Date('2027-05-22T19:00:00Z') }),
      ]);

    const recap = await weeklyRecap([refs[0]], { now: NOW_1362, timeZone: 'UTC', similarFor: 'user-1' });

    expect(recap.total).toBe(1);
    expect(recap.similar.cities[0].concerts.map((c) => c.id)).toEqual([3]);
  });

  it('is not in the similar section through a band that is linked but in no lineup, in any order', async () => {
    const linkedOnly = manchesterNight(1, [northlane, vana], { metadata: '["Northlane","Cenobia"]' });
    // Only the second of these says it is Northlane's night.
    const bare = manchesterNight(2, [vana], { name: 'Vana' });
    const titled = manchesterNight(3, [vana]);
    const similarWith = async (recapRow, similarRows) => {
      watchingACity(['Vana']);
      prisma.concert.findMany.mockResolvedValueOnce([recapRow]).mockResolvedValueOnce(similarRows);
      return weeklyRecap([refs[0]], { now: NOW_1362, timeZone: 'UTC', similarFor: 'user-1' });
    };

    const recap = await similarWith(linkedOnly, [bare]);
    expect(recap.similar).toBeUndefined();
    // Vana is not on this wishlist, so she is not counted as if she were.
    expect(recap.bands.map((b) => b.name)).toEqual(['Northlane']);
    expect((await similarWith(manchesterNight(1, [northlane]), [bare, titled])).similar).toBeUndefined();
    expect((await similarWith(manchesterNight(1, [northlane]), [titled, bare])).similar).toBeUndefined();
  });

  const similarBeside = async (recapRows, similarRows) => {
    watchingACity(['Vana']);
    prisma.concert.findMany.mockResolvedValueOnce(recapRows).mockResolvedValueOnce(similarRows);
    const { similar } = await weeklyRecap([refs[0]], { now: NOW_1362, timeZone: 'UTC', similarFor: 'user-1' });
    return (similar?.cities ?? []).flatMap((c) => c.concerts.map((show) => show.id));
  };
  const inAcademy = (id, bands, day, source) => manchesterNight(id, bands, {
    venue: 'Academy', source, sources: [], concert_date: new Date(`2027-04-${day}T19:00:00Z`),
  });

  it('keeps a second night in the similar section that a source of the first lists too', async () => {
    const first = [inAcademy(1, [northlane], 22, 'songkick'), inAcademy(2, [northlane], 22, 'bandsintown')];
    expect(await similarBeside(first, [inAcademy(3, [vana], 23, 'bandsintown')])).toEqual([3]);
    // One source's night, dated a day later by another, is the recap's.
    expect(await similarBeside([first[0]], [inAcademy(3, [vana], 23, 'bandsintown')])).toEqual([]);
    expect(await similarBeside([first[0]], [inAcademy(3, [vana], 23, 'bandsintown'), inAcademy(4, [vana], 24, 'songkick')]))
      .toEqual([4]);
  });

  it('sees a night in the recap through a row with no similar band on it', async () => {
    expect(await similarBeside([manchesterNight(1, [northlane])], [
      manchesterNight(2, [ref(3, 'Cenobia')], { metadata: '["Cenobia","Vana"]' }),
      manchesterNight(3, [vana], { name: 'Vana' }),
    ])).toEqual([]);
  });

  it('names only the similar bands on a show in that section', async () => {
    watchingACity(['Vana']);
    prisma.concert.findMany.mockResolvedValueOnce([])
      .mockResolvedValueOnce([manchesterNight(1, [vana, ref(3, 'Cenobia')])]);

    const { similar } = await weeklyRecap([refs[0]], { now: NOW_1362, timeZone: 'UTC', similarFor: 'user-1' });

    expect(similar.cities[0].concerts[0].bands.map((b) => b.name)).toEqual(['Vana']);
  });

  it("counts once in the similar bands' section too", async () => {
    watchingACity(['Northlane', 'Vana']);
    prisma.concert.findMany.mockResolvedValueOnce([])
      .mockResolvedValueOnce([manchesterNight(1, [vana]), manchesterNight(2, [northlane])]);

    const recap = await weeklyRecap([{ band_id: 9, tier: 'LOVE' }], { now: NOW_1362, timeZone: 'UTC', similarFor: 'user-1' });

    expect(recap.similar.total).toBe(1);
    expect(prisma.concert.findMany.mock.calls[1][0].select)
      .toMatchObject({ metadata: true, source: true, sources: true, latitude: true, longitude: true });
  });
});
