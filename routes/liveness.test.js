import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import request from 'supertest';
import { buildApp, installFakePrisma } from '../test/routeApp.js';

// Docker's HEALTHCHECK (THO-1117) calls /livez with no token. It must answer
// from the process alone: a database blip must not mark the container
// unhealthy, and the route must not be caught by any router's auth.
installFakePrisma({});

describe('GET /livez (THO-1117)', () => {
  it('answers 200 to an unauthenticated GET /livez without touching the database', async () => {
    const { default: routerTho1117 } = await import('./liveness.js');
    const res = await request(buildApp(routerTho1117)).get('/livez');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
    expect(res.headers['cache-control']).toContain('no-store');
  });

  it('reveals nothing beyond its status', async () => {
    const { default: routerTho1117 } = await import('./liveness.js');
    const res = await request(buildApp(routerTho1117)).get('/livez');
    expect(Object.keys(res.body)).toEqual(['status']);
  });

  it('is mounted in index.js ahead of every router that requires auth', () => {
    // index.js listens and starts cron, so it is read as source, as in
    // routes/data/albumShareMounts.test.js. A mount after /users would still
    // work today, but a later router with a catch-all auth would swallow it.
    const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    const live = src.indexOf('require("./routes/liveness")');
    const firstAuthed = src.indexOf('app.use("/users"');
    expect(live).toBeGreaterThan(-1);
    expect(live).toBeLessThan(firstAuthed);
  });
});
