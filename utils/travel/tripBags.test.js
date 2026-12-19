import { describe, it, expect, vi } from 'vitest';
import { bagsOfTripItems, TRIP_ITEM_BAG_SELECT } from './tripBags.js';

describe('bagsOfTripItems (THO-1086)', () => {
  it('asks once for the distinct bag ids, scoped to the caller, and keys the answer by id', async () => {
    const findMany = vi.fn(async () => [
      { id: 7, name: 'Daypack', brand: null, photo: 'data:a' },
      { id: 9, name: 'Duffel', brand: 'X', photo: null },
    ]);

    const bags = await bagsOfTripItems({ gearItem: { findMany } }, 'user-1', [
      { bag_id: 7 }, { bag_id: 7 }, { bag_id: 9 }, { bag_id: null }, {},
    ]);

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].where).toEqual({ id: { in: [7, 9] }, user_id: 'user-1' });
    expect(bags).toEqual({
      7: { id: 7, name: 'Daypack', brand: null, photo: 'data:a' },
      9: { id: 9, name: 'Duffel', brand: 'X', photo: null },
    });
  });

  it('does not touch the database when nothing is in a bag', async () => {
    const findMany = vi.fn();

    expect(await bagsOfTripItems({ gearItem: { findMany } }, 'user-1', [{ bag_id: null }, {}])).toEqual({});
    expect(await bagsOfTripItems({ gearItem: { findMany } }, 'user-1', [])).toEqual({});
    expect(findMany).not.toHaveBeenCalled();
  });

  it('selects no photo for a bag on an item', () => {
    expect(TRIP_ITEM_BAG_SELECT.select).toEqual({ id: true, name: true, brand: true });
  });
});
