import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import request from 'supertest';
import { buildApp, authHeader, installFakePrisma } from '../test/routeApp.js';

// THO-1114: Express 5 leaves req.body undefined for a request with no body,
// and three account handlers destructured it directly, so an empty request
// answered 500 instead of saying what was missing.
const prisma = installFakePrisma({
  user: { findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
  emailVerification: { findFirst: vi.fn(), delete: vi.fn(), deleteMany: vi.fn(), create: vi.fn() },
});

const require = createRequire(import.meta.url);
const router = require('./users.js');
const app = buildApp(router, '/users');

// The limiters on these routes are per account and module-level.
let emptyBodyAccountCounter = 0;
const emptyBodyAuth = () => authHeader({ id: `empty-body-${++emptyBodyAccountCounter}` });

beforeEach(() => {
  vi.clearAllMocks();
});

describe('account routes called with no body at all (THO-1114)', () => {
  it('PATCH /me/settings asks for a settings object', async () => {
    const res = await request(app).patch('/users/me/settings').set(...emptyBodyAuth());

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('settings must be a JSON object');
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('POST /email/request-change asks for the new address', async () => {
    const res = await request(app).post('/users/email/request-change').set(...emptyBodyAuth());

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('New email is required');
  });

  it('POST /email/verify-code asks for the code', async () => {
    const res = await request(app).post('/users/email/verify-code').set(...emptyBodyAuth());

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Verification code is required');
    expect(prisma.emailVerification.findFirst).not.toHaveBeenCalled();
  });
});
