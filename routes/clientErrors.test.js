import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import express from 'express';
import request from 'supertest';
import { installFakePrisma } from '../test/routeApp.js';

// POST /client-errors (THO-922). The route is mounted ahead of index.js's
// 10 MB parser, so it is tested on an app without one: buildApp adds that
// parser first, and its limit would hide the route's own.
installFakePrisma({});

const require = createRequire(import.meta.url);
const clientErrorsRouterTho922 = require('./clientErrors.js');

function clientErrorsAppTho922() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(clientErrorsRouterTho922);
  return app;
}

let clientErrorsIpTho922 = 0;
// Each test reports from its own address, so the per-IP limit of 20 is not
// spent by another test. The all-callers limit (100) is module-level too; the
// tests above its own describe stay well under it, and that describe loads a
// fresh copy of the router so it starts from zero.
const nextClientErrorsIpTho922 = () => `198.51.100.${++clientErrorsIpTho922}`;

const CLIENT_ERROR_SAMPLE_THO922 = {
  kind: 'render',
  name: 'TypeError',
  message: "Cannot read properties of undefined (reading 'name')",
  stack: 'TypeError: x\n    at Ab (https://concerts.example/assets/index-Cx1.js:1:2345)',
  componentStack: '\n    at BandCard\n    at ConcertList',
  view: '/history',
  commit: '1c1fd36aaabbbcccdddeeefff00011122233344',
};

const postClientError = (app, body, ip = nextClientErrorsIpTho922(), type = 'application/json') =>
  request(app)
    .post('/client-errors')
    .set('X-Forwarded-For', ip)
    .set('Content-Type', type)
    .send(typeof body === 'string' ? body : JSON.stringify(body));

let logged;
beforeEach(() => {
  logged = [];
  vi.spyOn(console, 'error').mockImplementation((...args) => { logged.push(args.join(' ')); });
});

describe('POST /client-errors (THO-922)', () => {
  it('logs one JSON line with the error, the view and the commit, and answers an empty 204', async () => {
    const res = await postClientError(clientErrorsAppTho922(), CLIENT_ERROR_SAMPLE_THO922);
    expect(res.status).toBe(204);
    expect(res.text).toBe('');
    expect(logged).toHaveLength(1);
    expect(logged[0]).not.toContain('\n');
    const line = JSON.parse(logged[0].replace(/^\[client-error\] /, ''));
    expect(line).toMatchObject({
      kind: 'render',
      message: CLIENT_ERROR_SAMPLE_THO922.message,
      view: '/history',
      commit: CLIENT_ERROR_SAMPLE_THO922.commit,
    });
    expect(line.stack).toContain('index-Cx1.js:1:2345');
  });

  it('needs no token, so an error on the login page is still reported', async () => {
    const res = await postClientError(clientErrorsAppTho922(), { ...CLIENT_ERROR_SAMPLE_THO922, view: '/user/login' });
    expect(res.status).toBe(204);
  });

  it('accepts text/plain, which the browser sends to skip a CORS preflight', async () => {
    const res = await postClientError(clientErrorsAppTho922(), CLIENT_ERROR_SAMPLE_THO922, undefined, 'text/plain;charset=UTF-8');
    expect(res.status).toBe(204);
    expect(logged).toHaveLength(1);
  });

  it('logs no token, email, header or address even when the body carries them', async () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJpZCI6InVzZXItMSJ9.c2lnbmF0dXJlc2lnbmF0dXJl';
    const res = await request(clientErrorsAppTho922())
      .post('/client-errors')
      .set('X-Forwarded-For', '198.51.100.250')
      .set('Authorization', `Bearer ${jwt}`)
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({
        ...CLIENT_ERROR_SAMPLE_THO922,
        message: `Failed for zoe@example.com with Bearer ${jwt}`,
        stack: 'at https://api.thorcode.dev/users/reset?token=abc123',
        view: '/album/9f8e7d6c5b4a39281706f5e4d3c2b1a0?x=1',
        password: 'hunter2',
        email: 'zoe@example.com',
      }));
    expect(res.status).toBe(204);
    const text = logged.join('\n');
    expect(text).not.toContain(jwt);
    expect(text).not.toContain('zoe@example.com');
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('abc123');
    expect(text).not.toContain('9f8e7d6c');
    expect(text).not.toContain('198.51.100.250');
    const line = JSON.parse(logged[0].replace(/^\[client-error\] /, ''));
    expect(Object.keys(line).sort()).toEqual(['at', 'commit', 'componentStack', 'kind', 'message', 'name', 'stack', 'view']);
    expect(line.view).toBe('/album/:redacted');
  });

  it('refuses a body over the cap with 413 and logs nothing, not even the parser error', async () => {
    const res = await postClientError(clientErrorsAppTho922(), { ...CLIENT_ERROR_SAMPLE_THO922, stack: 'x'.repeat(9000) });
    expect(res.status).toBe(413);
    expect(logged).toEqual([]);
  });

  it('answers 400 to a body that is not JSON or not a report, without logging it', async () => {
    const app = clientErrorsAppTho922();
    expect((await postClientError(app, '{"message": "password=hunter2', undefined, 'application/json')).status).toBe(400);
    expect((await postClientError(app, ['a'])).status).toBe(400);
    expect((await postClientError(app, { view: '/history' })).status).toBe(400);
    expect(logged).toEqual([]);
  });

  it('limits each address to 20 reports per quarter hour', async () => {
    const app = clientErrorsAppTho922();
    const ip = '203.0.113.9';
    for (let i = 0; i < 20; i++) {
      expect((await postClientError(app, CLIENT_ERROR_SAMPLE_THO922, ip)).status).toBe(204);
    }
    expect((await postClientError(app, CLIENT_ERROR_SAMPLE_THO922, ip)).status).toBe(429);
    expect(logged).toHaveLength(20);
    // Another address is not held back by that one.
    expect((await postClientError(app, CLIENT_ERROR_SAMPLE_THO922)).status).toBe(204);
  });

  it('is mounted in index.js ahead of the app-wide 10 MB JSON parser', () => {
    const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    const route = src.indexOf('require("./routes/clientErrors")');
    const bigParser = src.indexOf("app.use(express.json({ limit: '10mb' }))");
    expect(route).toBeGreaterThan(-1);
    expect(bigParser).toBeGreaterThan(-1);
    expect(route).toBeLessThan(bigParser);
  });
});

describe('POST /client-errors, the limit for all callers together (THO-922)', () => {
  it('stops the 101st report in a quarter hour whatever address it comes from', async () => {
    // A fresh copy of the router, so its limiters start empty: the tests above
    // spent part of the module-level budget.
    const routerPath = require.resolve('./clientErrors.js');
    delete require.cache[routerPath];
    const freshRouterTho922 = require('./clientErrors.js');
    expect(freshRouterTho922).not.toBe(clientErrorsRouterTho922);
    expect(freshRouterTho922.CLIENT_ERRORS_ALL_KEY).toBe('client-errors-all');
    const app = express();
    app.set('trust proxy', 1);
    app.use(freshRouterTho922);
    // One address each, so the per-IP limit of 20 never applies.
    for (let i = 1; i <= 100; i++) {
      expect((await postClientError(app, CLIENT_ERROR_SAMPLE_THO922, `192.0.2.${i}`)).status).toBe(204);
    }
    expect((await postClientError(app, CLIENT_ERROR_SAMPLE_THO922, '192.0.2.200')).status).toBe(429);
    expect((await postClientError(app, CLIENT_ERROR_SAMPLE_THO922, '2001:db8::1')).status).toBe(429);
    expect(logged).toHaveLength(100);
  });
});
