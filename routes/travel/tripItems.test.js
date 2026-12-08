import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { buildApp, authHeader, installFakePrisma } from '../../test/routeApp.js';

const prisma = installFakePrisma({
  trip: { findFirst: vi.fn(async () => ({ id: 1 })) },
  tripItem: { update: vi.fn(async ({ data }) => ({ id: 9, ...data })) },
  gearItem: { findFirst: vi.fn(async () => null) },
});

const { default: router } = await import('./tripItems.js');
const app = () => buildApp(router, '/travel/trips/:tripId/items');

beforeEach(() => {
  prisma.trip.findFirst = vi.fn(async () => ({ id: 1 }));
  prisma.tripItem.update = vi.fn(async ({ data }) => ({ id: 9, ...data }));
  // Nothing of the caller's matches: the gear id they are asking for belongs
  // to somebody else, which is what findFirst scoped by user_id returns.
  prisma.gearItem.findFirst = vi.fn(async () => null);
});

describe('linking a trip item to a gear item that is not yours', () => {
  // POST has always scoped the gear lookup to the caller. PATCH did not, and
  // answered with `include: { gear_item_rel: true }` — the whole GearItem row,
  // including its `photo`, a base64 data URL of the item. Gear ids are
  // sequential, so walking them returned every account's kit list.
  it('refuses the link rather than joining in a stranger\'s gear', async () => {
    const res = await request(app())
      .patch('/travel/trips/1/items/9')
      .set(...authHeader({ id: 'user-1' }))
      .send({ gear_item_id: 1234 });

    expect(res.status).toBe(404);
    expect(prisma.tripItem.update).not.toHaveBeenCalled();
  });

  it('checks the gear against the caller, not merely that it exists', async () => {
    await request(app())
      .patch('/travel/trips/1/items/9')
      .set(...authHeader({ id: 'user-1' }))
      .send({ gear_item_id: 1234 });

    expect(prisma.gearItem.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 1234, user_id: 'user-1' }),
    }));
  });

  it('allows a link to gear the caller does own', async () => {
    prisma.gearItem.findFirst = vi.fn(async () => ({ id: 77, worn: false }));

    const res = await request(app())
      .patch('/travel/trips/1/items/9')
      .set(...authHeader({ id: 'user-1' }))
      .send({ gear_item_id: 77 })
      .expect(200);

    expect(res.body.data.gear_item_id).toBe(77);
  });

  it('still lets a link be cleared, which owns nothing', async () => {
    // null means "unlink". Sending it through the ownership check would 404
    // every attempt to detach an item from its gear.
    await request(app())
      .patch('/travel/trips/1/items/9')
      .set(...authHeader({ id: 'user-1' }))
      .send({ gear_item_id: null })
      .expect(200);

    expect(prisma.gearItem.findFirst).not.toHaveBeenCalled();
  });

  it('leaves an edit that never mentions gear alone', async () => {
    await request(app())
      .patch('/travel/trips/1/items/9')
      .set(...authHeader({ id: 'user-1' }))
      .send({ name: 'Rain shell' })
      .expect(200);

    expect(prisma.gearItem.findFirst).not.toHaveBeenCalled();
  });
});

describe('PATCH /travel/trips/:tripId/items/reorder', () => {
  it('answers a malformed entry with 400 rather than failing the transaction as a 500', async () => {
    prisma.$transaction = vi.fn(async (ops) => Promise.all(ops));
    prisma.tripItem.updateMany = vi.fn(async () => ({ count: 1 }));

    const res = await request(app())
      .patch('/travel/trips/1/items/reorder')
      .set(...authHeader({ id: 'user-1' }))
      .send({ items: [{ id: 1, sort_order: 0 }, { id: 'two', sort_order: 1 }] });

    expect(res.status).toBe(400);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('reorders within this trip only', async () => {
    prisma.$transaction = vi.fn(async (ops) => Promise.all(ops));
    prisma.tripItem.updateMany = vi.fn(async () => ({ count: 1 }));

    const res = await request(app())
      .patch('/travel/trips/1/items/reorder')
      .set(...authHeader({ id: 'user-1' }))
      .send({ items: [{ id: '5', sort_order: 2 }] });

    expect(res.status).toBe(200);
    expect(prisma.tripItem.updateMany).toHaveBeenCalledWith({ where: { id: 5, trip_id: 1 }, data: { sort_order: 2 } });
  });
});

describe('PATCH an item\'s text fields', () => {
  const patch = (body) => request(app())
    .patch('/travel/trips/1/items/9')
    .set(...authHeader({ id: 'user-1' }))
    .send(body);

  // POST requires a name; PATCH saved "" as one, and .trim() on a null or a
  // number threw before the try and answered 500.
  it.each([
    ['an empty name', { name: '' }, 'name'],
    ['a blank name', { name: '   ' }, 'name'],
    ['a null name', { name: null }, 'name'],
    ['a numeric category', { category: 5 }, 'category'],
    ['a numeric note', { note: 5 }, 'note'],
    ['an object url', { url: {} }, 'url'],
  ])('refuses %s with a 400 that names the field', async (_, body, field) => {
    const res = await patch(body);

    expect(res.status).toBe(400);
    expect(res.body.error).toContain(field);
    expect(prisma.tripItem.update).not.toHaveBeenCalled();
  });

  it('still renames, trimmed', async () => {
    const res = await patch({ name: '  Rain shell  ' }).expect(200);

    expect(res.body.data.name).toBe('Rain shell');
  });

  it('still clears a note with null, and a blank category to null', async () => {
    await patch({ note: null, category: '  ' }).expect(200);

    expect(prisma.tripItem.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { note: null, category: null },
    }));
  });

  it('keeps the old message for an item id that is not a number', async () => {
    const res = await request(app())
      .patch('/travel/trips/1/items/abc')
      .set(...authHeader({ id: 'user-1' }))
      .send({ name: 'Rain shell' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Invalid parameters');
  });
});

describe('a gear id that is not a number', () => {
  it('is a 400, not a Prisma error', async () => {
    const res = await request(app())
      .patch('/travel/trips/1/items/9')
      .set(...authHeader({ id: 'user-1' }))
      .send({ gear_item_id: 'abc' });

    expect(res.status).toBe(400);
    expect(prisma.gearItem.findFirst).not.toHaveBeenCalled();
  });

  it.each([true, '1e3', '5.5', -3])('is refused as %j, which parseInt would misread', async (value) => {
    const res = await request(app())
      .patch('/travel/trips/1/items/9')
      .set(...authHeader({ id: 'user-1' }))
      .send({ gear_item_id: value });

    expect(res.status).toBe(400);
    expect(prisma.gearItem.findFirst).not.toHaveBeenCalled();
  });
});

describe('PATCH /travel/trips/:tripId/items/bulk (THO-654)', () => {
  const bulkPatchTho654 = (body) => request(app())
    .patch('/travel/trips/1/items/bulk')
    .set(...authHeader({ id: 'user-1' }))
    .send(body);

  it('sets one status on every listed item of this trip in one update', async () => {
    prisma.tripItem.count = vi.fn(async () => 3);
    prisma.tripItem.updateMany = vi.fn(async () => ({ count: 3 }));

    const res = await bulkPatchTho654({ ids: [4, '5', 6, 4], status: 'PACKED' }).expect(200);

    expect(res.body.data).toEqual({ ids: [4, 5, 6], status: 'PACKED' });
    expect(prisma.tripItem.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [4, 5, 6] }, trip_id: 1 },
      data: { status: 'PACKED' },
    });
  });

  it('refuses the whole request when an id is not on this trip', async () => {
    prisma.tripItem.count = vi.fn(async () => 1);
    prisma.tripItem.updateMany = vi.fn(async () => ({ count: 1 }));

    const res = await bulkPatchTho654({ ids: [4, 999], status: 'PACKED' });

    expect(res.status).toBe(404);
    expect(prisma.tripItem.count).toHaveBeenCalledWith({ where: { id: { in: [4, 999] }, trip_id: 1 } });
    expect(prisma.tripItem.updateMany).not.toHaveBeenCalled();
  });

  it('answers 404 for somebody else\'s trip before touching items', async () => {
    prisma.trip.findFirst = vi.fn(async () => null);
    prisma.tripItem.updateMany = vi.fn();

    expect((await bulkPatchTho654({ ids: [4], status: 'PACKED' })).status).toBe(404);
    expect(prisma.tripItem.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    [{ ids: [4], status: 'LOST' }],
    [{ ids: [], status: 'PACKED' }],
    [{ ids: 4, status: 'PACKED' }],
    [{ ids: [4, 'x'], status: 'PACKED' }],
    [{ ids: [0], status: 'PACKED' }],
  ])('answers 400 for %j', async (body) => {
    prisma.tripItem.updateMany = vi.fn();
    expect((await bulkPatchTho654(body)).status).toBe(400);
    expect(prisma.tripItem.updateMany).not.toHaveBeenCalled();
  });
});

describe('a trip item note of a megabyte (THO-981)', () => {
  const hugeItemNoteTho981 = 'x'.repeat(1000000);

  it('is refused on create', async () => {
    prisma.tripItem.create = vi.fn(async ({ data }) => ({ id: 9, ...data }));

    const res = await request(app())
      .post('/travel/trips/1/items')
      .set(...authHeader({ id: 'user-1' }))
      .send({ name: 'Rain shell', note: hugeItemNoteTho981 });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('note');
    expect(prisma.tripItem.create).not.toHaveBeenCalled();
  });

  it('is refused on edit', async () => {
    const res = await request(app())
      .patch('/travel/trips/1/items/9')
      .set(...authHeader({ id: 'user-1' }))
      .send({ note: hugeItemNoteTho981 });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('note');
    expect(prisma.tripItem.update).not.toHaveBeenCalled();
  });
});

describe('a trip item\'s count per day (THO-1056)', () => {
  const sendPerDayTho1056 = (method, path, body) => request(app())[method](path)
    .set(...authHeader({ id: 'user-1' }))
    .send(body);

  it('saves a whole number on create and on edit', async () => {
    prisma.tripItem.create = vi.fn(async ({ data }) => ({ id: 9, ...data }));

    const created = await sendPerDayTho1056('post', '/travel/trips/1/items', { name: 'Pills', per_day: 2 });
    expect(created.status).toBe(201);
    expect(prisma.tripItem.create.mock.calls[0][0].data.per_day).toBe(2);

    const edited = await sendPerDayTho1056('patch', '/travel/trips/1/items/9', { per_day: 3 });
    expect(edited.status).toBe(200);
    expect(prisma.tripItem.update.mock.calls[0][0].data.per_day).toBe(3);
  });

  it('clears with null, and leaves it alone on an edit that does not mention it', async () => {
    await sendPerDayTho1056('patch', '/travel/trips/1/items/9', { per_day: null });
    expect(prisma.tripItem.update.mock.calls[0][0].data).toEqual({ per_day: null });

    await sendPerDayTho1056('patch', '/travel/trips/1/items/9', { name: 'Vitamins' });
    expect(prisma.tripItem.update.mock.calls[1][0].data).not.toHaveProperty('per_day');
  });

  it.each([0, -1, 1.5, '2', 1001, true])('refuses %j with a 400', async (per_day) => {
    const res = await sendPerDayTho1056('patch', '/travel/trips/1/items/9', { per_day });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('per_day');
    expect(prisma.tripItem.update).not.toHaveBeenCalled();
  });
});

describe('a gear item\'s daily dose on a trip item', () => {
  const addGearDoseItem = (body) => request(app()).post('/travel/trips/1/items')
    .set(...authHeader({ id: 'user-1' }))
    .send({ name: 'Ibuprofen', gear_item_id: 77, ...body });

  beforeEach(() => {
    prisma.tripItem.create = vi.fn(async ({ data }) => ({ id: 9, ...data }));
    prisma.gearItem.findFirst = vi.fn(async () => ({ worn: false, per_day: 2 }));
  });

  it('takes the gear\'s dose when the request names none', async () => {
    await addGearDoseItem({}).expect(201);
    expect(prisma.tripItem.create.mock.calls[0][0].data.per_day).toBe(2);
  });

  it('keeps a dose the request sends, null included', async () => {
    await addGearDoseItem({ per_day: 3 }).expect(201);
    await addGearDoseItem({ per_day: null }).expect(201);
    expect(prisma.tripItem.create.mock.calls.map((call) => call[0].data.per_day)).toEqual([3, null]);
  });
});

describe('trip item input (THO-1111)', () => {
  const sendTho1111 = (method, path, body) => request(app())[method](path)
    .set(...authHeader({ id: 'user-1' }))
    .send(body);
  const postTho1111Item = (body) => sendTho1111('post', '/travel/trips/1/items', body);
  const patchTho1111Item = (body) => sendTho1111('patch', '/travel/trips/1/items/9', body);

  beforeEach(() => {
    prisma.tripItem.create = vi.fn(async ({ data }) => ({ id: 9, ...data }));
  });

  // Each of these answered 500 (or, for the 101-character category, reached
  // Prisma, which the fake accepts), so the assertion is on the write.
  it.each([
    ['a 201-character name', 'post', { name: 'x'.repeat(201) }, 'name'],
    ['a 101-character category', 'post', { name: 'Shell', category: 'x'.repeat(101) }, 'category'],
    ['a number category', 'post', { name: 'Shell', category: 5 }, 'category'],
    ['an object url', 'post', { name: 'Shell', url: {} }, 'url'],
    ['a 201-character name on edit', 'patch', { name: 'x'.repeat(201) }, 'name'],
  ])('refuses %s with a 400 that names the field', async (_, method, body, field) => {
    const path = method === 'post' ? '/travel/trips/1/items' : '/travel/trips/1/items/9';
    const res = await sendTho1111(method, path, body);

    expect(res.status).toBe(400);
    expect(res.body.error).toContain(field);
    expect(prisma.tripItem.create).not.toHaveBeenCalled();
    expect(prisma.tripItem.update).not.toHaveBeenCalled();
  });

  // Express 5 leaves req.body undefined when nothing was sent.
  it.each(['post', 'patch'])('answers a %s with no body with a 400', async (method) => {
    const path = method === 'post' ? '/travel/trips/1/items' : '/travel/trips/1/items/9';
    const res = await request(app())[method](path).set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(400);
    expect(prisma.tripItem.create).not.toHaveBeenCalled();
    expect(prisma.tripItem.update).not.toHaveBeenCalled();
  });

  it("sets a trip item's bag on create and on edit, checked against the caller", async () => {
    prisma.gearItem.findFirst = vi.fn(async () => ({ id: 5 }));

    const created = await postTho1111Item({ name: 'Socks', bag_id: 5 });
    expect(created.status).toBe(201);
    expect(prisma.tripItem.create.mock.calls[0][0].data.bag_id).toBe(5);

    const edited = await patchTho1111Item({ bag_id: '5' });
    expect(edited.status).toBe(200);
    expect(prisma.tripItem.update.mock.calls[0][0].data).toEqual({ bag_id: 5 });

    expect(prisma.gearItem.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 5, user_id: 'user-1' },
    }));
  });

  it('clears the bag with null without looking anything up', async () => {
    await patchTho1111Item({ bag_id: null }).expect(200);

    expect(prisma.tripItem.update.mock.calls[0][0].data).toEqual({ bag_id: null });
    expect(prisma.gearItem.findFirst).not.toHaveBeenCalled();
  });

  it.each(['abc', true, '1e3', -3])('refuses bag_id %j as not an id', async (bag_id) => {
    const res = await patchTho1111Item({ bag_id });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('bag_id');
    expect(prisma.gearItem.findFirst).not.toHaveBeenCalled();
    expect(prisma.tripItem.update).not.toHaveBeenCalled();
  });

  it("answers 404 for a bag that is not the caller's, and writes nothing", async () => {
    const created = await postTho1111Item({ name: 'Socks', bag_id: 5 });
    const edited = await patchTho1111Item({ bag_id: 5 });

    expect(created.status).toBe(404);
    expect(created.body.error).toBe('Bag not found');
    expect(edited.status).toBe(404);
    expect(edited.body.error).toBe('Bag not found');
    expect(prisma.tripItem.create).not.toHaveBeenCalled();
    expect(prisma.tripItem.update).not.toHaveBeenCalled();
  });

  it('checks the bag and the gear separately when both are sent', async () => {
    // Only gear 7 is the caller's; bag 5 is somebody else's.
    prisma.gearItem.findFirst = vi.fn(async ({ where }) => (where.id === 7 ? { id: 7, worn: false } : null));

    const res = await postTho1111Item({ name: 'Socks', gear_item_id: 7, bag_id: 5 });

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Bag not found');
    expect(prisma.tripItem.create).not.toHaveBeenCalled();
  });

  it('still defaults status to BOUGHT and sort_order to 0 on create', async () => {
    await postTho1111Item({ name: 'Socks', status: '', sort_order: null }).expect(201);

    const { data } = prisma.tripItem.create.mock.calls[0][0];
    expect(data.status).toBe('BOUGHT');
    expect(data.sort_order).toBe(0);
  });

  // Both reached Prisma and answered 500.
  it.each([
    ['an empty status', { status: '' }, 'status'],
    ['a null sort_order', { sort_order: null }, 'sort_order'],
  ])('refuses %s on edit', async (_, body, field) => {
    const res = await patchTho1111Item(body);

    expect(res.status).toBe(400);
    expect(res.body.error).toContain(field);
    expect(prisma.tripItem.update).not.toHaveBeenCalled();
  });
});

// travel-bag swaps the answer into its list as it is; without bag_rel the item
// was filed under no bag until a reload.
describe('a trip item answered by POST or PATCH carries its bag (THO-1126)', () => {
  const THO1126_BAG_SELECT = { select: { id: true, name: true, brand: true, photo: true } };

  it('asks for the bag when creating an item', async () => {
    prisma.tripItem.create = vi.fn(async ({ data }) => ({ id: 9, ...data }));
    await request(app())
      .post('/travel/trips/1/items')
      .set(...authHeader({ id: 'user-1' }))
      .send({ name: 'Socks' })
      .expect(201);

    expect(prisma.tripItem.create.mock.calls[0][0].include).toEqual({ gear_item_rel: true, bag_rel: THO1126_BAG_SELECT });
  });

  it('asks for the bag when editing an item', async () => {
    await request(app())
      .patch('/travel/trips/1/items/9')
      .set(...authHeader({ id: 'user-1' }))
      .send({ name: 'Socks' })
      .expect(200);

    expect(prisma.tripItem.update.mock.calls[0][0].include).toEqual({ gear_item_rel: true, bag_rel: THO1126_BAG_SELECT });
  });
});
