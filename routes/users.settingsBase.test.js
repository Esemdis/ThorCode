import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import request from 'supertest';
import { buildApp, authHeader, installFakePrisma } from '../test/routeApp.js';

// THO-1129: User.settings is a free-form Json column, so a row can hold a
// string or an array. Spreading one into the merge made numbered keys that
// were written back, and with THO-1115's key bound a long string locked the
// account out of saving.
const prisma = installFakePrisma({
  user: { findUnique: vi.fn(), update: vi.fn() },
  $queryRaw: vi.fn(async () => []),
  $transaction: vi.fn(async (run) => run(prisma)),
});

const require = createRequire(import.meta.url);
const router = require('./users.js');
const app = buildApp(router, '/users');

// The limiters on these routes are per account and module-level.
let settingsBaseAccountCounter = 0;
const settingsBaseAuth = () => authHeader({ id: `settings-base-${++settingsBaseAccountCounter}` });

function settingsBaseStored(settings) {
  prisma.user.findUnique.mockResolvedValue({ settings });
  prisma.user.update.mockImplementation(async ({ data }) => ({ id: 1, settings: data.settings }));
}

const settingsBasePatch = (settings) =>
  request(app).patch('/users/me/settings').set(...settingsBaseAuth()).send({ settings });

beforeEach(() => {
  vi.clearAllMocks();
});

describe('PATCH /me/settings with a stored value that is not an object (THO-1129)', () => {
  it('drops a stored string instead of spreading it into numbered keys (THO-1129)', async () => {
    settingsBaseStored('abc');
    const res = await settingsBasePatch({ themeMode: 'dark' });
    expect(res.status).toBe(200);
    expect(prisma.user.update.mock.calls[0][0].data.settings).toEqual({ themeMode: 'dark' });
  });

  it('drops a stored array instead of spreading it into numbered keys', async () => {
    settingsBaseStored(['a', 'b']);
    const res = await settingsBasePatch({ themeMode: 'dark' });
    expect(res.status).toBe(200);
    expect(prisma.user.update.mock.calls[0][0].data.settings).toEqual({ themeMode: 'dark' });
  });

  it('still merges onto a stored object, with the sent keys winning', async () => {
    settingsBaseStored({ themeMode: 'light', weeklyRecap: true });
    const res = await settingsBasePatch({ themeMode: 'dark' });
    expect(res.status).toBe(200);
    expect(prisma.user.update.mock.calls[0][0].data.settings).toEqual({ themeMode: 'dark', weeklyRecap: true });
  });

  it('a long stored string no longer locks the account out of saving', async () => {
    settingsBaseStored('x'.repeat(60));
    const res = await settingsBasePatch({ themeMode: 'dark' });
    expect(res.status).toBe(200);
    expect(res.body.settings).toEqual({ themeMode: 'dark' });
  });

  it('treats a stored null as an empty object', async () => {
    settingsBaseStored(null);
    const res = await settingsBasePatch({ themeMode: 'dark' });
    expect(res.status).toBe(200);
    expect(prisma.user.update.mock.calls[0][0].data.settings).toEqual({ themeMode: 'dark' });
  });
});
