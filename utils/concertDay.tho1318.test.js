import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { fmtDate } from './emailTemplate.js';
import { buildDiscordEmbeds } from './discordEmbeds.js';

// Late enough that any zone east of Greenwich is already on the next day.
const LATE = '2027-08-14T22:30:00.000Z';

describe('the day of a late show on a server east of Greenwich', () => {
  const zone = process.env.TZ;
  beforeAll(() => { process.env.TZ = 'Europe/Berlin'; });
  afterAll(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });

  it('is the show\'s own day in mail', () => {
    expect(fmtDate(LATE)).toContain('14 Aug 2027');
  });

  it('is the show\'s own day on Discord', () => {
    const embeds = buildDiscordEmbeds({ title: 'New', concerts: [{ concert_date: LATE, city: 'Oslo', country: 'NO', venue: 'Rockefeller' }] });
    expect(JSON.stringify(embeds)).toContain('14 Aug 2027');
  });
});
