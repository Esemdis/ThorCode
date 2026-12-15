import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import { installFakePrisma } from '../test/routeApp.js';

const prisma = installFakePrisma({
  notificationDigestRun: {
    findFirst: vi.fn(async () => ({ id: 1, last_run_at: new Date('2026-09-25T08:00:00Z') })),
    create: vi.fn(),
    update: vi.fn(async () => ({})),
    // The claim on the window (THO-974). Won by default; a test that loses it
    // says so itself.
    updateMany: vi.fn(async () => ({ count: 1 })),
  },
  concertBandReference: { findMany: vi.fn() },
  notificationSubscription: { findMany: vi.fn() },
  wishlist: { findMany: vi.fn(async () => []) },
});

// This file's own copies — it is CommonJS and loads them through Node's
// require, which an ESM import would not share.
const require = createRequire(import.meta.url);
const mail = require('./mail.js');
const { runNotificationDigest } = require('./concertNotifyDigest.js');

const OPETH = { id: 9, name: 'Opeth' };
const GOJIRA = { id: 2, name: 'Gojira' };
// Created inside the window the run reads (it last ran 2026-09-25 08:00).
const concert = (id, over = {}) => ({
  id, name: null, venue: 'Debaser', city: 'Stockholm', country: 'SE', city_id: 12,
  concert_date: new Date('2026-11-02T19:00:00Z'), url: null, created_at: new Date('2026-09-25T09:00:00Z'),
  bands: [{ band_rel: OPETH }], ...over,
});
// One act put on a show's bill, as the digest reads it.
const linked = (show, band = show.bands[0].band_rel) => ({ band_rel: band, concert_rel: show });
const subscriber = (id, over = {}) => ({
  id, user_id: `user-${id}`, band_id: 9, city_id: null, tour_query: null, venue_query: null,
  user_rel: { id: `user-${id}`, email: `u${id}@example.test` }, ...over,
});

beforeEach(() => {
  prisma.concertBandReference.findMany.mockResolvedValue([linked(concert(100))]);
  prisma.notificationSubscription.findMany.mockResolvedValue([subscriber(1), subscriber(2)]);
});

describe('runNotificationDigest', () => {
  it('gives the window back when no digest could be sent at all', async () => {
    // A bad key or an email outage used to move the window on regardless,
    // and every concert in it was never mailed to anyone. The claim already
    // moved it (THO-974), so it is put back, but only if it still holds this
    // run's claim: a later run that took it since must not be undone.
    vi.spyOn(mail, 'sendDigestEmail').mockRejectedValue(new Error('Email service error: invalid key'));

    const result = await runNotificationDigest();

    expect(result).toMatchObject({ sent: 0, failed: 2 });
    expect(prisma.notificationDigestRun.update).not.toHaveBeenCalled();
    const since = new Date('2026-09-25T08:00:00Z');
    const [claim, restore] = prisma.notificationDigestRun.updateMany.mock.calls.map(([arg]) => arg);
    expect(prisma.notificationDigestRun.updateMany).toHaveBeenCalledTimes(2);
    const claimedAt = claim.data.last_run_at;
    expect(restore).toEqual({ where: { id: 1, last_run_at: claimedAt }, data: { last_run_at: since } });
  });

  it('moves the window on once any digest went out, with the claim and nothing after', async () => {
    vi.spyOn(mail, 'sendDigestEmail')
      .mockResolvedValueOnce({ data: { id: 'a' } })
      .mockRejectedValueOnce(new Error('rate limited'));

    const result = await runNotificationDigest();

    expect(result).toMatchObject({ sent: 1, failed: 1 });
    expect(prisma.notificationDigestRun.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.notificationDigestRun.update).not.toHaveBeenCalled();
  });

  it('sends nothing when another process already claimed the window', async () => {
    // dev and prd share one database, and both ran this job at 09:00: each
    // read the same cursor and both sent the same digest (THO-974).
    prisma.notificationDigestRun.updateMany.mockResolvedValue({ count: 0 });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const send = vi.spyOn(mail, 'sendDigestEmail').mockResolvedValue({ data: { id: 'a' } });

    const result = await runNotificationDigest();

    expect(result).toEqual({ sent: 0, concerts: 0, failed: 0, skipped: true });
    expect(send).not.toHaveBeenCalled();
    expect(prisma.concertBandReference.findMany).not.toHaveBeenCalled();
    expect(prisma.notificationDigestRun.update).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('already taken'));
  });

  it('claims the window from the cursor it read, before reading or sending anything', async () => {
    const order = [];
    prisma.notificationDigestRun.updateMany.mockImplementation(async () => { order.push('claim'); return { count: 1 }; });
    prisma.concertBandReference.findMany.mockImplementation(async () => { order.push('read'); return [linked(concert(100))]; });
    vi.spyOn(mail, 'sendDigestEmail').mockImplementation(async () => { order.push('send'); return { data: { id: 'a' } }; });

    await runNotificationDigest();

    expect(order).toEqual(['claim', 'read', 'send', 'send']);
    const { where, data } = prisma.notificationDigestRun.updateMany.mock.calls[0][0];
    expect(where).toEqual({ id: 1, last_run_at: new Date('2026-09-25T08:00:00Z') });
    expect(data.last_run_at).toBeInstanceOf(Date);
  });

  it('moves the window with the claim alone when nothing is new', async () => {
    prisma.concertBandReference.findMany.mockResolvedValue([]);

    const result = await runNotificationDigest();

    expect(result).toMatchObject({ sent: 0, concerts: 0 });
    expect(prisma.notificationDigestRun.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.notificationDigestRun.update).not.toHaveBeenCalled();
  });

  it('reads the oldest cursor row, so two processes read the same one', async () => {
    vi.spyOn(mail, 'sendDigestEmail').mockResolvedValue({ data: { id: 'a' } });

    await runNotificationDigest();

    expect(prisma.notificationDigestRun.findFirst).toHaveBeenCalledWith({ orderBy: { id: 'asc' } });
  });

  it('mails only shows still to come, not a past one imported today', async () => {
    // A show added from setlist.fm history is created today with a date years
    // back. Read by created_at alone, it went out as a new concert.
    vi.spyOn(mail, 'sendDigestEmail').mockResolvedValue({ data: { id: 'a' } });

    await runNotificationDigest();

    const { where } = prisma.concertBandReference.findMany.mock.calls[0][0];
    const from = where.concert_rel.OR.find((clause) => clause.concert_date?.gte).concert_date.gte;
    expect(from.toISOString()).toBe(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
    // "Date TBA" is how the email already prints one without a date.
    expect(where.concert_rel.OR).toContainEqual({ concert_date: null });
  });

  it('asks only for links with a created_at in the window, so a back-linked act (null) is never news', async () => {
    // backlinkBandToConcerts writes its links with created_at null (THO-1102):
    // the band was on the stored bill already. A bounded range is what keeps
    // those out; a looser filter (an OR on null, or none) would mail them as
    // newly joined acts while Discord stays quiet.
    vi.spyOn(mail, 'sendDigestEmail').mockResolvedValue({ data: { id: 'a' } });

    await runNotificationDigest();

    const { where } = prisma.concertBandReference.findMany.mock.calls[0][0];
    expect(Object.keys(where.created_at).sort()).toEqual(['gt', 'lte']);
    expect(where.created_at.gt).toBeInstanceOf(Date);
    expect(where.created_at.lte).toBeInstanceOf(Date);
    expect(where.OR).toBeUndefined();
  });

  it('mails a band watch about a show stored without a city', async () => {
    // A festival is often filed with a venue and no resolved city; a band watch
    // names no city, so the show must not be filtered out by one.
    prisma.concertBandReference.findMany.mockResolvedValue([linked(concert(101, { city: null, country: null, city_id: null }))]);
    const send = vi.spyOn(mail, 'sendDigestEmail').mockResolvedValue({ data: { id: 'a' } });

    await runNotificationDigest();

    const { where } = prisma.concertBandReference.findMany.mock.calls[0][0];
    expect(where.concert_rel).not.toHaveProperty('city_id');
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][0].items[0]).toMatchObject({ city: null, country: null });
  });

  it('prints a show with no city without the word null', () => {
    const html = mail.buildDigestHtml([{ name: null, bandNames: ['Opeth'], venue: 'Refshaleøen', city: null, country: null, date: null, url: null }]);

    expect(html).toContain('Refshaleøen');
    expect(html).not.toContain('null');
  });

  describe('an act added to a show mailed before', () => {
    // Copenhell, found with Opeth on it weeks ago. Gojira joined it since the
    // last run. Read by when the row was created, it was never news again.
    const festival = concert(300, {
      name: 'Copenhell 2027', venue: 'Refshaleøen', city: 'Copenhagen', city_id: 40,
      created_at: new Date('2026-09-01T09:00:00Z'), bands: [{ band_rel: OPETH }, { band_rel: GOJIRA }],
    });

    beforeEach(() => {
      prisma.concertBandReference.findMany.mockResolvedValue([linked(festival, GOJIRA)]);
    });

    it('mails a festival watch, naming the act that joined', async () => {
      const send = vi.spyOn(mail, 'sendDigestEmail').mockResolvedValue({ data: { id: 'a' } });
      prisma.notificationSubscription.findMany.mockResolvedValue([subscriber(1, { band_id: null, tour_query: 'copenhell' })]);

      await runNotificationDigest();

      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0].items).toEqual([expect.objectContaining({
        name: 'Copenhell 2027', bandNames: ['Opeth', 'Gojira'], newBandNames: ['Gojira'],
      })]);
    });

    it('sends the whole bill the act joined, and which of it the watcher follows', async () => {
      // Most of a festival's bill has no Band row — it is scraped names in
      // metadata — and the email is where "what is this joining?" is answered.
      const send = vi.spyOn(mail, 'sendDigestEmail').mockResolvedValue({ data: { id: 'a' } });
      prisma.concertBandReference.findMany.mockResolvedValue([
        linked({ ...festival, metadata: JSON.stringify(['Ghost', 'Uncle Acid & the Deadbeats']) }, GOJIRA),
      ]);
      prisma.notificationSubscription.findMany.mockResolvedValue([subscriber(1, { band_id: null, tour_query: 'copenhell' })]);
      prisma.wishlist.findMany.mockResolvedValue([{ user_id: 'user-1', bands: [{ band_id: OPETH.id, tier: 'LOVE' }] }]);

      await runNotificationDigest();

      expect(send.mock.calls[0][0].items[0]).toMatchObject({
        bandNames: ['Opeth', 'Gojira', 'Ghost', 'Uncle Acid & the Deadbeats'],
        newBandNames: ['Gojira'],
        yourBands: [{ name: 'Opeth', tier: 'LOVE' }],
      });
    });

    it('does not mail a band watch about another act joining its band\'s show', async () => {
      const send = vi.spyOn(mail, 'sendDigestEmail').mockResolvedValue({ data: { id: 'a' } });

      await runNotificationDigest();

      expect(send).not.toHaveBeenCalled();
    });
  });

  it('presents a show new in this window as new, not as acts added to it', async () => {
    const send = vi.spyOn(mail, 'sendDigestEmail').mockResolvedValue({ data: { id: 'a' } });

    await runNotificationDigest();

    expect(send.mock.calls[0][0].items[0].newBandNames).toBeNull();
  });
});

describe('buildDigestHtml', () => {
  it('escapes scraped text and drops links that are not http', () => {
    const html = mail.buildDigestHtml([{
      name: '<img src=x onerror=alert(1)>', bandNames: [], venue: 'Debaser & Co', city: 'Stockholm', country: 'SE',
      date: '2026-11-02T19:00:00Z', url: 'javascript:alert(1)',
    }]);

    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
    expect(html).toContain('Debaser &amp; Co');
    expect(html).not.toContain('javascript:');
  });

  it('keeps a real link', () => {
    const html = mail.buildDigestHtml([{
      name: null, bandNames: ['Opeth'], venue: 'Debaser', city: 'Stockholm', country: 'SE',
      date: '2026-11-02T19:00:00Z', url: 'https://www.songkick.com/concerts/1?a=1&b=2',
    }]);

    expect(html).toContain('href="https://www.songkick.com/concerts/1?a=1&amp;b=2"');
    expect(html).toContain('>Opeth</a>');
  });

  // The complaint this layout answers: an act joining a festival arrived as one
  // line of names, with no sign of the bill it was joining.
  const festival = (over = {}) => ({
    name: 'Copenhell 2027', bandNames: ['Opeth', 'Gojira'], newBandNames: ['Gojira'],
    venue: 'Refshaleøen', city: 'Copenhagen', country: 'DK', date: '2027-06-17T00:00:00Z', url: null, ...over,
  });

  it('heads an added act with the show it joined, and sets the new acts apart from the bill', () => {
    const html = mail.buildDigestHtml([festival()]);

    expect(html).toContain('Copenhell 2027');
    expect(html).toContain('New on the bill &middot; 1');
    expect(html).toContain('Gojira');
    // The acts that were already on it, named rather than left out, and not
    // counted among the news.
    expect(html).toContain('Already announced &middot; 1');
    expect(html).toContain('Opeth');
    expect(html).not.toContain('New on the bill &middot; 2');
  });

  it('marks the acts you follow, wherever they sit on the bill', () => {
    const html = mail.buildDigestHtml([festival({
      // Stored as the scraper wrote it; followed under the band row's name.
      bandNames: ['Opeth (SWE)', 'Gojira', 'Ghost'], newBandNames: ['Gojira'], yourBands: [{ name: 'Opeth', tier: 'FOLLOW' }],
    })]);

    expect(html).toContain('★ Opeth (SWE)');
    expect(html).toContain('on your wishlist');
    expect(html).not.toContain('★ Ghost');
  });

  it('counts a long bill rather than printing all of it', () => {
    const rest = Array.from({ length: 45 }, (_, i) => `Act ${i + 1}`);
    const html = mail.buildDigestHtml([festival({ bandNames: ['Gojira', ...rest], newBandNames: ['Gojira'] })]);

    expect(html).toContain('Already announced &middot; 45');
    expect(html).toContain('and 5 more');
    expect(html).not.toContain('Act 41');
  });

  it('says nothing about an act being new on a show nobody has been told about', () => {
    const html = mail.buildDigestHtml([festival({ newBandNames: null })]);

    expect(html).toContain('On the bill &middot; 2');
    expect(html).not.toContain('Already announced');
  });
});
