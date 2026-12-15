import { describe, it, expect } from 'vitest';
import { followedTiersByUser } from './notificationMatch.js';

describe('followedTiersByUser', () => {
  it("gives each user's tier per band, for the email to list loved bands first", () => {
    const tiers = followedTiersByUser([
      { user_id: 'u1', bands: [{ band_id: 1, tier: 'LOVE' }, { band_id: 2, tier: 'FOLLOW' }] },
      { user_id: 'u2', bands: [{ band_id: 1, tier: 'LIKE' }] },
    ]);

    expect(tiers.get('u1')).toEqual(new Map([[1, 'LOVE'], [2, 'FOLLOW']]));
    expect(tiers.get('u2')).toEqual(new Map([[1, 'LIKE']]));
  });

  it('keeps the stronger tier when one user has the same band on two wishlists', () => {
    const tiers = followedTiersByUser([
      { user_id: 'u1', bands: [{ band_id: 1, tier: 'FOLLOW' }] },
      { user_id: 'u1', bands: [{ band_id: 1, tier: 'LIKE' }] },
    ]);

    expect(tiers.get('u1').get(1)).toBe('LIKE');
  });

  // followedBandsByUser accepts both row shapes, so this does too. Only the
  // digest calls it today; the Discord path (/wishlists/notify) does not.
  it('reads the band id off band_rel too, as followedBandsByUser does', () => {
    const tiers = followedTiersByUser([{ user_id: 'u1', bands: [{ band_rel: { id: 7 }, tier: 'LOVE' }] }]);

    expect(tiers.get('u1').get(7)).toBe('LOVE');
  });
});
