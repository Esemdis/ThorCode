import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { buildApp, authHeader, installFakePrisma } from '../../test/routeApp.js';

const prisma = installFakePrisma({
  travelWishlistItem: {
    updateMany: vi.fn(), update: vi.fn(),
    findMany: vi.fn(), count: vi.fn(), create: vi.fn(), delete: vi.fn(),
  },
  gearItem: { create: vi.fn(async () => ({ id: 1 })) },
  $transaction: vi.fn(async (fn) => fn(prisma)),
});

const { default: router } = await import('./wishlist.js');
const app = buildApp(router, '/travel/wishlist');

const ITEM = { id: 3, name: 'Tent', brand: 'Hilleberg', model: 'Akto', category: 'Shelter', url: null, notes: null, dimensions: null, keywords: ['tent'] };

describe('ticking an item as bought', () => {
  beforeEach(() => {
    prisma.travelWishlistItem.update.mockResolvedValue({ ...ITEM, bought: true });
  });

  it('adds it to the gear closet on the transition', async () => {
    prisma.travelWishlistItem.updateMany.mockResolvedValue({ count: 1 });

    const res = await request(app).patch('/travel/wishlist/3').set(...authHeader({ id: 'user-1' })).send({ bought: true });

    expect(res.status).toBe(200);
    expect(prisma.travelWishlistItem.updateMany).toHaveBeenCalledWith({
      where: { id: 3, user_id: 'user-1', bought: false },
      data: { bought: true },
    });
    expect(prisma.gearItem.create).toHaveBeenCalledTimes(1);
  });

  it('does not add it twice when the transition was someone else\'s', async () => {
    // Two ticks at once both used to read "not bought" and each create a gear
    // row. The conditional write lets only one of them match.
    prisma.travelWishlistItem.updateMany.mockResolvedValue({ count: 0 });

    const res = await request(app).patch('/travel/wishlist/3').set(...authHeader({ id: 'user-1' })).send({ bought: true });

    expect(res.status).toBe(200);
    expect(prisma.gearItem.create).not.toHaveBeenCalled();
  });

  it('answers 404 for an item that is not the caller\'s', async () => {
    prisma.travelWishlistItem.updateMany.mockResolvedValue({ count: 0 });
    prisma.travelWishlistItem.update.mockRejectedValue(Object.assign(new Error('not found'), { code: 'P2025' }));

    const res = await request(app).patch('/travel/wishlist/3').set(...authHeader({ id: 'user-1' })).send({ bought: true });

    expect(res.status).toBe(404);
    expect(prisma.gearItem.create).not.toHaveBeenCalled();
  });
});

// THO-1104: the SYSTEM machine token passed a router-wide check, so it could
// list, create, edit and delete wishlist items under its own id. It needs the
// keywords and nothing else.
const SYSTEM_WISHLIST_TOKEN_1104 = { id: 'system-1', role: 'SYSTEM' };

describe('the SYSTEM token on the travel wishlist', () => {
  it.each([
    ['get', '/travel/wishlist'],
    ['post', '/travel/wishlist'],
    ['patch', '/travel/wishlist/3'],
    ['delete', '/travel/wishlist/3'],
  ])('is refused %s %s with 403 and touches nothing', async (method, path) => {
    const res = await request(app)[method](path).set(...authHeader(SYSTEM_WISHLIST_TOKEN_1104)).send({ name: 'Tent', bought: true });

    expect(res.status).toBe(403);
    expect(prisma.travelWishlistItem.findMany).not.toHaveBeenCalled();
    expect(prisma.travelWishlistItem.create).not.toHaveBeenCalled();
    expect(prisma.travelWishlistItem.updateMany).not.toHaveBeenCalled();
    expect(prisma.travelWishlistItem.delete).not.toHaveBeenCalled();
  });

  it('still reads every unbought keyword, across users', async () => {
    prisma.travelWishlistItem.findMany.mockResolvedValue([{ keywords: ['tent', 'stove'] }, { keywords: ['tent'] }]);

    const res = await request(app).get('/travel/wishlist/keywords').set(...authHeader(SYSTEM_WISHLIST_TOKEN_1104));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: ['stove', 'tent'] });
    expect(prisma.travelWishlistItem.findMany).toHaveBeenCalledWith({ where: { bought: false }, select: { keywords: true } });
  });
});

describe('people on the travel wishlist after THO-1104', () => {
  it.each(['USER', 'ADMIN'])('lets %s list their own items', async (role) => {
    prisma.travelWishlistItem.findMany.mockResolvedValue([ITEM]);
    prisma.travelWishlistItem.count.mockResolvedValue(1);

    const res = await request(app).get('/travel/wishlist').set(...authHeader({ id: 'user-1', role }));

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([ITEM]);
    expect(prisma.travelWishlistItem.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { user_id: 'user-1' } }));
  });

  it.each(['USER', 'ADMIN'])('lets %s delete their own item', async (role) => {
    prisma.travelWishlistItem.delete.mockResolvedValue(ITEM);

    const res = await request(app).delete('/travel/wishlist/3').set(...authHeader({ id: 'user-1', role }));

    expect(res.status).toBeLessThan(300);
    expect(prisma.travelWishlistItem.delete).toHaveBeenCalledTimes(1);
  });

  it.each(['USER', 'ADMIN'])('lets %s read only their own keywords', async (role) => {
    prisma.travelWishlistItem.findMany.mockResolvedValue([{ keywords: ['tent'] }]);

    const res = await request(app).get('/travel/wishlist/keywords').set(...authHeader({ id: 'user-1', role }));

    expect(res.status).toBe(200);
    expect(prisma.travelWishlistItem.findMany).toHaveBeenCalledWith({ where: { user_id: 'user-1', bought: false }, select: { keywords: true } });
  });
});
