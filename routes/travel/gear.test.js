import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { buildApp, authHeader, installFakePrisma } from '../../test/routeApp.js';

// Seeded before the routers are imported — see installFakePrisma. One fake for
// the four closet routers, since what is under test is the same thing in each:
// that a malformed body is answered before anything reaches the database.
const prisma = installFakePrisma({
  gearItem: { create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findFirst: vi.fn() },
  loadout: { create: vi.fn(), update: vi.fn() },
  tripTodo: { create: vi.fn(), update: vi.fn() },
  trip: { findFirst: vi.fn() },
  loadoutEntry: { deleteMany: vi.fn(), updateMany: vi.fn() },
  tripItem: { deleteMany: vi.fn(), updateMany: vi.fn() },
  $transaction: vi.fn(async (ops) => Promise.all(ops)),
});

const gear = buildApp((await import('./gear.js')).default);
const loadouts = buildApp((await import('./loadouts.js')).default);
// Mounted as index.js mounts them, so ownsTrip sees :tripId.
const todos = buildApp((await import('./tripTodos.js')).default, '/trips/:tripId/todos');

const user = authHeader({ id: 'user-1' });

beforeEach(() => {
  prisma.gearItem.create.mockImplementation(async ({ data }) => ({ id: 3, ...data }));
  prisma.gearItem.update.mockImplementation(async ({ data }) => ({ id: 3, ...data }));
  prisma.gearItem.updateMany.mockResolvedValue({ count: 1 });
  prisma.gearItem.findFirst.mockResolvedValue({ id: 3, name: 'Bag', brand: 'Osprey', model: null });
  prisma.trip.findFirst.mockResolvedValue({ id: 5 });
});

describe('POST /travel/gear', () => {
  it('creates the item from the normalised form, as the caller\'s', async () => {
    const res = await request(gear).post('/').set(...user)
      .send({ name: ' Bag ', currency: 'eur', retail_price: '12.50', tags: ['a '] });

    expect(res.status).toBe(201);
    expect(prisma.gearItem.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        user_id: 'user-1', name: 'Bag', currency: 'EUR', retail_price: 12.5, tags: ['a'],
      }),
    });
  });

  it('answers a fill level that is not a number with 400, not a 500 from Prisma', async () => {
    const res = await request(gear).post('/').set(...user).send({ name: 'Bag', fill_level: 'full' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/fill_level/);
    expect(prisma.gearItem.create).not.toHaveBeenCalled();
  });
});

describe('PATCH /travel/gear/:id', () => {
  it('refuses a list where the item\'s fields belong, and writes nothing', async () => {
    const res = await request(gear).patch('/3').set(...user).send([{ name: 'Daypack' }]);

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/JSON object/);
    expect(prisma.gearItem.update).not.toHaveBeenCalled();
  });

  // Express 5 leaves req.body undefined when no body is sent.
  it('answers a request with no body with 400, not a 500, and writes nothing', async () => {
    const res = await request(gear).patch('/3').set(...user);

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/JSON object/);
    expect(prisma.gearItem.update).not.toHaveBeenCalled();
  });

  it('renames every copy of the same product, found by what it was called before', async () => {
    const res = await request(gear).patch('/3').set(...user).send({ name: 'Daypack' });

    expect(res.status).toBe(200);
    expect(prisma.gearItem.updateMany).toHaveBeenCalledWith({
      where: { user_id: 'user-1', id: { not: 3 }, name: 'Bag', brand: 'Osprey', model: null },
      data: { name: 'Daypack' },
    });
  });

  it('keeps a per-copy change to the one copy', async () => {
    await request(gear).patch('/3').set(...user).send({ fill_level: 30 }).expect(200);

    expect(prisma.gearItem.update).toHaveBeenCalledWith({
      where: { id: 3, user_id: 'user-1' }, data: { fill_level: 30 },
    });
    expect(prisma.gearItem.updateMany).not.toHaveBeenCalled();
  });

  describe('an upgrade (THO-1060)', () => {
    const upgradeTentReplacement = { id: 9, name: 'Lighter tent', category: 'Shelter' };
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-11-26T15:00:00Z'));
      prisma.gearItem.findFirst.mockResolvedValueOnce(upgradeTentReplacement);
    });
    afterEach(() => vi.useRealTimers());

    it('swaps the replacement into loadouts and trips still ahead, with the retirement', async () => {
      await request(gear).patch('/3').set(...user).send({ retired: true, replaced_by_id: 9 }).expect(200);

      const mine = { user_id: 'user-1' };
      // Today's trip is not "ahead": you are already leaving with the old one.
      const ahead = { ...mine, OR: [{ start_date: null }, { start_date: { gt: new Date('2026-11-26T00:00:00Z') } }] };
      expect(prisma.loadoutEntry.deleteMany).toHaveBeenCalledWith({
        where: { gear_item_id: 3, loadout_rel: { ...mine, entries: { some: { gear_item_id: 9 } } } },
      });
      expect(prisma.loadoutEntry.updateMany).toHaveBeenCalledWith({ where: { gear_item_id: 3, loadout_rel: mine }, data: { gear_item_id: 9 } });
      expect(prisma.loadoutEntry.updateMany).toHaveBeenCalledWith({ where: { bag_id: 3, loadout_rel: mine }, data: { bag_id: 9 } });
      expect(prisma.tripItem.deleteMany).toHaveBeenCalledWith({
        where: { gear_item_id: 3, trip_rel: { ...ahead, items: { some: { gear_item_id: 9 } } } },
      });
      expect(prisma.tripItem.updateMany).toHaveBeenCalledWith({
        where: { gear_item_id: 3, trip_rel: ahead },
        data: { gear_item_id: 9, name: 'Lighter tent', category: 'Shelter' },
      });
      expect(prisma.tripItem.updateMany).toHaveBeenCalledWith({ where: { bag_id: 3, trip_rel: ahead }, data: { bag_id: 9 } });
      // One transaction: the retirement and all six carry-over writes.
      expect(prisma.$transaction.mock.calls.at(-1)[0]).toHaveLength(7);
    });

    it('leaves loadouts and trips alone when the link is set without retiring', async () => {
      await request(gear).patch('/3').set(...user).send({ replaced_by_id: 9 }).expect(200);

      expect(prisma.loadoutEntry.updateMany).not.toHaveBeenCalled();
      expect(prisma.tripItem.updateMany).not.toHaveBeenCalled();
    });
  });

  it('answers a name that is not text with 400; .trim() on it was a 500', async () => {
    const res = await request(gear).patch('/3').set(...user).send({ name: 12 });

    expect(res.status).toBe(400);
    expect(prisma.gearItem.update).not.toHaveBeenCalled();
  });
});

describe('the other closet routes, given a body they cannot store', () => {
  it('refuses a loadout budget that is not a whole number', async () => {
    const res = await request(loadouts).patch('/2').set(...user).send({ weight_budget: 'heavy' });

    expect(res.status).toBe(400);
    expect(prisma.loadout.update).not.toHaveBeenCalled();
  });

  it('refuses todo text that is not a string, and a sort position that is not whole', async () => {
    const text = await request(todos).patch('/trips/5/todos/4').set(...user).send({ text: 12 });
    const order = await request(todos).patch('/trips/5/todos/4').set(...user).send({ sort_order: 'top' });

    expect([text.status, order.status]).toEqual([400, 400]);
    expect(prisma.tripTodo.update).not.toHaveBeenCalled();
  });
});

describe('a replacement loop (THO-1112)', () => {
  const loopTentUser = authHeader({ id: 'user-1' });
  beforeEach(() => {
    prisma.gearItem.update.mockImplementation(async ({ data }) => ({ id: 3, ...data }));
    prisma.gearItem.updateMany.mockResolvedValue({ count: 1 });
  });

  it('refuses A replaced by B when B is already replaced by A', async () => {
    prisma.gearItem.findFirst.mockResolvedValueOnce({ id: 9, name: 'Tent', category: 'Shelter', replaced_by_id: 3 });
    await request(gear).patch('/3').set(...loopTentUser).send({ replaced_by_id: 9 }).expect(400);
    expect(prisma.gearItem.update).not.toHaveBeenCalled();
    expect(prisma.gearItem.updateMany).not.toHaveBeenCalled();
  });

  it('refuses a loop further down the chain', async () => {
    prisma.gearItem.findFirst
      .mockResolvedValueOnce({ id: 9, name: 'Tent', category: 'Shelter', replaced_by_id: 12 })
      .mockResolvedValueOnce({ replaced_by_id: 3 });
    await request(gear).patch('/3').set(...loopTentUser).send({ replaced_by_id: 9 }).expect(400);
    expect(prisma.gearItem.update).not.toHaveBeenCalled();
    expect(prisma.gearItem.updateMany).not.toHaveBeenCalled();
  });

  it('accepts a chain that ends', async () => {
    prisma.gearItem.findFirst
      .mockResolvedValueOnce({ id: 9, name: 'Tent', category: 'Shelter', replaced_by_id: 12 })
      .mockResolvedValueOnce({ replaced_by_id: null });
    await request(gear).patch('/3').set(...loopTentUser).send({ replaced_by_id: 9 }).expect(200);
  });

  it('stops walking at the bound', async () => {
    let id = 100;
    prisma.gearItem.findFirst.mockResolvedValueOnce({ id: 9, name: 'Tent', category: 'Shelter', replaced_by_id: id });
    prisma.gearItem.findFirst.mockImplementation(async () => ({ replaced_by_id: ++id }));
    await request(gear).patch('/3').set(...loopTentUser).send({ replaced_by_id: 9 }).expect(400);
    expect(prisma.gearItem.findFirst.mock.calls.length).toBeLessThanOrEqual(51);
    expect(prisma.gearItem.update).not.toHaveBeenCalled();
  });
});
