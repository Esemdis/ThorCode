import { describe, it, expect } from 'vitest';
import { normaliseTripItemInput } from './tripItemInput.js';

describe('normaliseTripItemInput on a create', () => {
  it('trims text, blanks to null, and fills the defaults', () => {
    expect(normaliseTripItemInput({ name: '  Rain shell ', category: '  ', url: ' https://x.test ' })).toEqual({
      data: {
        name: 'Rain shell', category: null, url: 'https://x.test', note: null,
        status: 'BOUGHT', sort_order: 0, gear_item_id: null,
      },
    });
  });

  it('leaves worn and per_day out when not sent, because the route reads them off the gear', () => {
    const { data } = normaliseTripItemInput({ name: 'Pills' });
    expect(data).not.toHaveProperty('worn');
    expect(data).not.toHaveProperty('per_day');
  });

  it('keeps a per_day of null, which is a choice and not an absence', () => {
    expect(normaliseTripItemInput({ name: 'Pills', per_day: null }).data.per_day).toBeNull();
  });

  it.each([undefined, null, [], 'text', 5])('refuses a body of %j', (body) => {
    expect(normaliseTripItemInput(body).error).toContain('JSON object');
  });

  it('needs a name of 1 to 200 characters', () => {
    expect(normaliseTripItemInput({}).error).toContain('name');
    expect(normaliseTripItemInput({ name: 'x'.repeat(201) }).error).toContain('name');
    expect(normaliseTripItemInput({ name: 'x'.repeat(200) }).data.name).toHaveLength(200);
  });

  it('reads a gear id of 0 or false as none', () => {
    expect(normaliseTripItemInput({ name: 'a', gear_item_id: 0 }).data.gear_item_id).toBeNull();
    expect(normaliseTripItemInput({ name: 'a', gear_item_id: '12' }).data.gear_item_id).toBe(12);
  });
});

describe('normaliseTripItemInput on an edit', () => {
  const edit = (body) => normaliseTripItemInput(body, { partial: true });

  it('returns only the fields that were sent', () => {
    expect(edit({ note: null, category: '  ' })).toEqual({ data: { note: null, category: null } });
    expect(edit({})).toEqual({ data: {} });
  });

  it('refuses an empty or null name, an empty status and a null sort_order', () => {
    expect(edit({ name: '' }).error).toContain('name');
    expect(edit({ name: null }).error).toContain('name');
    expect(edit({ status: '' }).error).toBe('Invalid status');
    expect(edit({ status: 'LOST' }).error).toBe('Invalid status');
    expect(edit({ sort_order: null }).error).toContain('sort_order');
  });

  it('refuses a sort_order past what the column holds', () => {
    expect(edit({ sort_order: 2147483648 }).error).toContain('sort_order');
    expect(edit({ sort_order: 3 }).data).toEqual({ sort_order: 3 });
  });

  it('sets, clears and refuses a bag', () => {
    expect(edit({ bag_id: 5 }).data).toEqual({ bag_id: 5 });
    expect(edit({ bag_id: '5' }).data).toEqual({ bag_id: 5 });
    expect(edit({ bag_id: null }).data).toEqual({ bag_id: null });
    expect(edit({ bag_id: '' }).data).toEqual({ bag_id: null });
    expect(edit({ bag_id: 'abc' }).error).toContain('bag_id');
    expect(edit({ bag_id: 0 }).error).toContain('bag_id');
  });
});
