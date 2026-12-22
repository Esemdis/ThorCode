/**
 * A followed show that a reconcile removes (THO-1273), against Postgres: the
 * follows cascade with the concert, so deleting it lost both the show and who
 * wanted to hear about it. A fake client has no cascade to lose them to.
 *
 * Skipped unless INTEGRATION_DATABASE_URL is set; see regressions.test.js.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import express from 'express';
import request from 'supertest';

const url = process.env.INTEGRATION_DATABASE_URL;
const require = createRequire(import.meta.url);

describe.skipIf(!url)('a followed show a reconcile removes (THO-1273)', () => {
  let prisma;
  let mail;
  let runTicketAlerts;
  let app;
  let auth;
  const RUN = `ul${Date.now()}`;
  const COUNTRY = 'XU';

  beforeAll(() => {
    process.env.DATABASE_URL = url;
    process.env.JWT_SECRET ||= 'integration-secret';
    prisma = require('../../prisma/client.js');
    mail = require('../../utils/mail.js');
    ({ runTicketAlerts } = require('../../utils/ticketAlerts.js'));
    app = express().use(express.json()).use('/data/concerts', require('../../routes/data/bands.js'));
    // The scraper has no account row, so not a login token (THO-898); an
    // `exp` so THO-1016 accepts it.
    auth = `Bearer ${require('jsonwebtoken').sign({ id: `${RUN}-scraper`, role: 'SYSTEM' }, process.env.JWT_SECRET, { expiresIn: '1h' })}`;
  });

  beforeEach(() => {
    vi.spyOn(mail, 'sendTicketAlertEmail').mockResolvedValue({ data: { id: 'x' } });
  });

  afterAll(async () => {
    await prisma.concertBandReference.deleteMany({ where: { band_rel: { name: { startsWith: RUN } } } });
    await prisma.concert.deleteMany({ where: { country: COUNTRY } });
    await prisma.user.deleteMany({ where: { email: { startsWith: RUN } } });
    await prisma.band.deleteMany({ where: { name: { startsWith: RUN } } });
    await prisma.$disconnect();
  });

  // A band with two shows to come, one of which its listing is about to drop,
  // and somebody following that one if `followed`.
  const scenarioTho1273 = async (key, { followed = true } = {}) => {
    const band = await prisma.band.create({ data: { name: `${RUN} ${key}` } });
    const makeShow = (part, day) => prisma.concert.create({
      data: {
        country: COUNTRY, city: `${RUN} Oslo`, venue: `${part} hall`, name: `${RUN} ${key} ${part}`,
        created_at: new Date(), on_sale: false, concert_date: new Date(`2099-0${day}-13T19:00:00Z`),
        source: 'songkick', event_id: `sk_${RUN}_${key}_${part}`, bands: { create: { band: band.id } },
      },
    });
    const kept = await makeShow('kept', 2);
    const dropped = await makeShow('dropped', 6);
    const email = `${RUN}-${key}@example.test`;
    if (followed) {
      const user = await prisma.user.create({ data: { id: `${RUN}-${key}`, email } });
      await prisma.concertFollow.create({ data: { user_id: user.id, concert_id: dropped.id, told_state: 'unknown' } });
    }
    const reconcile = async () => {
      const res = await request(app).post(`/data/concerts/bands/${band.id}/reconcile`).set('Authorization', auth)
        .send({ upcoming: [{ event_id: kept.event_id, concert_date: kept.concert_date }] });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ stale_removed: 1, resync_bands: [] });
    };
    // By recipient: other test files' follows are in the same database.
    const sent = () => mail.sendTicketAlertEmail.mock.calls.map(([arg]) => arg).filter((arg) => arg.to === email);
    const rows = async () => ({
      concert: await prisma.concert.findUnique({ where: { id: dropped.id } }),
      follows: await prisma.concertFollow.findMany({ where: { concert_id: dropped.id } }),
    });
    return { band, dropped, reconcile, sent, rows };
  };

  it('tells a follower once when a reconcile removes their show, then drops the show', async () => {
    const { dropped, reconcile, sent, rows } = await scenarioTho1273('told');

    await reconcile();
    await runTicketAlerts();

    expect(sent()).toHaveLength(1);
    expect(sent()[0].items).toEqual([expect.objectContaining({ alert: 'No longer listed', title: dropped.name, tickets: null })]);
    expect(await rows()).toEqual({ concert: null, follows: [] });

    await runTicketAlerts();
    expect(sent()).toHaveLength(1);
  });

  it('keeps the show and the follow when the send fails, and tells them on the next run', async () => {
    const { reconcile, sent, rows } = await scenarioTho1273('retry');
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await reconcile();
    mail.sendTicketAlertEmail.mockRejectedValue(new Error('Email service error'));
    await runTicketAlerts();

    expect(sent()).toHaveLength(1);
    const owed = await rows();
    expect(owed.concert).not.toBeNull();
    expect(owed.follows).toEqual([expect.objectContaining({ told_state: 'unlisted' })]);

    mail.sendTicketAlertEmail.mockResolvedValue({ data: { id: 'x' } });
    await runTicketAlerts();

    expect(sent()).toHaveLength(2);
    expect(await rows()).toEqual({ concert: null, follows: [] });
  });

  it('deletes a removed show nobody follows in the reconcile itself', async () => {
    const { reconcile, rows } = await scenarioTho1273('unfollowed', { followed: false });

    await reconcile();

    expect((await rows()).concert).toBeNull();
  });

  it('keeps the follow, and says nothing, when the show is listed again before the alert', async () => {
    const { band, dropped, reconcile, sent, rows } = await scenarioTho1273('relisted');

    await reconcile();
    const res = await request(app).post('/data/concerts/bulk').set('Authorization', auth).send({ concerts: [{
      country: COUNTRY, city: dropped.city, venue: dropped.venue, concert_date: dropped.concert_date,
      event_id: dropped.event_id, bands: [{ band_id: band.id }],
    }] });
    expect(res.status).toBeLessThan(300);
    await runTicketAlerts();

    expect(sent()).toHaveLength(0);
    const { concert, follows } = await rows();
    expect(concert).not.toBeNull();
    expect(follows).toEqual([expect.objectContaining({ told_state: 'unknown' })]);
  });
});
