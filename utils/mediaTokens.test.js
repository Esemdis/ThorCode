import crypto from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  MEDIA_TOKEN_TTL_SECONDS, MEDIA_COPIES, signMediaToken, verifyMediaToken, mediaUrls,
} from './mediaTokens.js';

let savedJwtSecret;

const sign = (payload, secret) =>
  crypto.createHmac('sha256', secret).update(payload).digest('base64url');

beforeEach(() => {
  process.env.MEDIA_URL_SECRET = 'test-media-secret';
  savedJwtSecret = process.env.JWT_SECRET;
});

afterEach(() => {
  if (savedJwtSecret !== undefined) {
    process.env.JWT_SECRET = savedJwtSecret;
  } else {
    delete process.env.JWT_SECRET;
  }
});

describe('signMediaToken and verifyMediaToken', () => {
  it('verifies a token it just minted', () => {
    const token = signMediaToken({ mediaId: 7, userId: 'user-1', copy: 'file' });
    expect(verifyMediaToken(token, { mediaId: 7, copy: 'file' })).toEqual({ ok: true, userId: 'user-1' });
  });

  it('refuses a token minted for a different file', () => {
    // Without the media id inside the signature, one valid URL would unlock
    // every file, since the id is otherwise just a number in the path.
    const token = signMediaToken({ mediaId: 7, userId: 'user-1', copy: 'file' });
    expect(verifyMediaToken(token, { mediaId: 8, copy: 'file' })).toEqual({ ok: false, reason: 'mismatch' });
  });

  // One hour on the clock, in seconds since the epoch: 997_200 is 277 × 3600,
  // so every token minted in this hour expires at HOUR_END plus the TTL.
  const HOUR_START = 997_200;
  const HOUR_END = HOUR_START + 3600;

  it('refuses a token once its hour and its TTL have both run out', () => {
    const token = signMediaToken({ mediaId: 7, userId: 'user-1', copy: 'file', now: HOUR_START + 1234 });
    const later = HOUR_END + MEDIA_TOKEN_TTL_SECONDS;
    expect(verifyMediaToken(token, { mediaId: 7, copy: 'file', now: later })).toEqual({ ok: false, reason: 'expired' });
  });

  it('still accepts a token one second before it expires', () => {
    const token = signMediaToken({ mediaId: 7, userId: 'user-1', copy: 'file', now: HOUR_START + 1234 });
    const later = HOUR_END + MEDIA_TOKEN_TTL_SECONDS - 1;
    expect(verifyMediaToken(token, { mediaId: 7, copy: 'file', now: later }).ok).toBe(true);
  });

  it('mints the same token all hour, so the browser cache can hit', () => {
    // The expiry is inside the signature. At one-second resolution every
    // listing minted a different URL for the same file, and a year-long
    // immutable cache keyed by URL was never hit a second time.
    const first = signMediaToken({ mediaId: 7, userId: 'user-1', copy: 'file', now: HOUR_START });
    const last = signMediaToken({ mediaId: 7, userId: 'user-1', copy: 'file', now: HOUR_END - 1 });
    expect(last).toBe(first);
  });

  it('mints a different token once the hour turns', () => {
    const before = signMediaToken({ mediaId: 7, userId: 'user-1', copy: 'file', now: HOUR_END - 1 });
    const after = signMediaToken({ mediaId: 7, userId: 'user-1', copy: 'file', now: HOUR_END });
    expect(after).not.toBe(before);
  });

  it('lasts the whole TTL even when minted in the last second of an hour', () => {
    // Rounded up, never down: a URL minted at 13:59:59 must not stop working
    // at 19:00, an hour short of what a browsing session was promised.
    const now = HOUR_END - 1;
    const token = signMediaToken({ mediaId: 7, userId: 'user-1', copy: 'file', now });
    expect(verifyMediaToken(token, { mediaId: 7, copy: 'file', now: now + MEDIA_TOKEN_TTL_SECONDS }).ok).toBe(true);
  });

  it('never outlives the TTL by more than an hour', () => {
    const now = HOUR_START;
    const token = signMediaToken({ mediaId: 7, userId: 'user-1', copy: 'file', now });
    expect(verifyMediaToken(token, { mediaId: 7, copy: 'file', now: now + MEDIA_TOKEN_TTL_SECONDS + 3600 }))
      .toEqual({ ok: false, reason: 'expired' });
  });

  it('refuses a token whose payload was edited', () => {
    const token = signMediaToken({ mediaId: 7, userId: 'user-1', copy: 'file' });
    const [payload, sig] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ m: 7, u: 'someone-else', e: 9e9 })).toString('base64url');
    expect(verifyMediaToken(`${forged}.${sig}`, { mediaId: 7, copy: 'file' })).toEqual({ ok: false, reason: 'signature' });
    expect(payload).not.toBe(forged);
  });

  it('binds a token to the copy it was minted for', () => {
    // One token used to go on all four URLs, so the thumbnail URL a tile shows
    // also opened the full-resolution original at /file.
    const thumb = signMediaToken({ mediaId: 7, userId: 'user-1', copy: 'thumb' });
    expect(verifyMediaToken(thumb, { mediaId: 7, copy: 'thumb' })).toEqual({ ok: true, userId: 'user-1' });
    expect(verifyMediaToken(thumb, { mediaId: 7, copy: 'file' })).toEqual({ ok: false, reason: 'copy' });
  });

  it('mints a different token for each copy of the same file', () => {
    const tokens = MEDIA_COPIES.map((copy) => signMediaToken({
      mediaId: 7, userId: 'user-1', copy, now: HOUR_START,
    }));
    expect(new Set(tokens).size).toBe(MEDIA_COPIES.length);
  });

  it("keeps one copy's token byte-identical within the hour", () => {
    // The byte routes' immutable cache is keyed by URL; a copy in the payload
    // must not cost it the hour-long hit.
    for (const copy of MEDIA_COPIES) {
      const first = signMediaToken({ mediaId: 7, userId: 'user-1', copy, now: HOUR_START });
      const last = signMediaToken({ mediaId: 7, userId: 'user-1', copy, now: HOUR_END - 1 });
      expect(last).toBe(first);
    }
  });

  it('refuses a token signed without a copy', () => {
    // What every token minted before copies were signed looks like. Read as
    // good for any copy, an old thumbnail URL would still open the original.
    const secret = process.env.MEDIA_URL_SECRET;
    const forged = Buffer.from(JSON.stringify({ m: 7, u: 'user-1', e: 9e9 })).toString('base64url');
    const sig = sign(forged, secret);
    expect(verifyMediaToken(`${forged}.${sig}`, { mediaId: 7, copy: 'file' })).toEqual({ ok: false, reason: 'malformed' });
  });

  it('throws when asked to sign an unknown copy', () => {
    for (const copy of [undefined, 'poster', 'display', 'FILE', '']) {
      expect(() => signMediaToken({ mediaId: 7, userId: 'user-1', copy })).toThrow(/copy/);
    }
  });

  it('refuses a token signed with a different secret', () => {
    const token = signMediaToken({ mediaId: 7, userId: 'user-1', copy: 'file', secret: 'other' });
    expect(verifyMediaToken(token, { mediaId: 7, copy: 'file' })).toEqual({ ok: false, reason: 'signature' });
  });

  it('refuses anything that is not a token at all', () => {
    for (const junk of ['', 'abc', 'a.b.c', null, undefined]) {
      expect(verifyMediaToken(junk, { mediaId: 7, copy: 'file' }).ok).toBe(false);
    }
  });

  it('is not the JWT secret', () => {
    // Rotating the media secret should invalidate image URLs, not log everyone
    // out, and a leaked image link must never be mistakable for a session.
    process.env.JWT_SECRET = 'test-media-secret';
    process.env.MEDIA_URL_SECRET = 'a-different-secret';
    const token = signMediaToken({ mediaId: 7, userId: 'user-1', copy: 'file' });
    expect(verifyMediaToken(token, { mediaId: 7, copy: 'file', secret: process.env.JWT_SECRET }).ok).toBe(false);
  });

  it('refuses to sign with no secret configured', () => {
    delete process.env.MEDIA_URL_SECRET;
    expect(() => signMediaToken({ mediaId: 7, userId: 'user-1', copy: 'file' })).toThrow(/MEDIA_URL_SECRET/);
  });

  it('refuses to sign with no user id configured', () => {
    expect(() => signMediaToken({ mediaId: 7, userId: undefined })).toThrow(/userId/);
  });

  it('a token carrying no user claim is refused rather than verifying with no user', () => {
    const secret = process.env.MEDIA_URL_SECRET;
    const forged = Buffer.from(JSON.stringify({ m: 7, c: 'file', e: 9e9 })).toString('base64url');
    const sig = sign(forged, secret);
    expect(verifyMediaToken(`${forged}.${sig}`, { mediaId: 7, copy: 'file' })).toEqual({ ok: false, reason: 'malformed' });
  });

  it('a token whose media id is a string where the route passes a number is refused', () => {
    const secret = process.env.MEDIA_URL_SECRET;
    const forged = Buffer.from(JSON.stringify({ m: '7', u: 'user-1', c: 'file', e: 9e9 })).toString('base64url');
    const sig = sign(forged, secret);
    expect(verifyMediaToken(`${forged}.${sig}`, { mediaId: 7, copy: 'file' })).toEqual({ ok: false, reason: 'malformed' });
  });

  it('a token with a missing or non-numeric expiry is refused', () => {
    const secret = process.env.MEDIA_URL_SECRET;
    const forgedNoExpiry = Buffer.from(JSON.stringify({ m: 7, u: 'user-1', c: 'file' })).toString('base64url');
    const forgedStringExpiry = Buffer.from(JSON.stringify({ m: 7, u: 'user-1', c: 'file', e: '9e9' })).toString('base64url');
    const sigNoExpiry = sign(forgedNoExpiry, secret);
    const sigStringExpiry = sign(forgedStringExpiry, secret);
    expect(verifyMediaToken(`${forgedNoExpiry}.${sigNoExpiry}`, { mediaId: 7, copy: 'file' })).toEqual({ ok: false, reason: 'malformed' });
    expect(verifyMediaToken(`${forgedStringExpiry}.${sigStringExpiry}`, { mediaId: 7, copy: 'file' })).toEqual({ ok: false, reason: 'malformed' });
  });

  it('a validly-signed payload that is literally null is refused rather than throwing', () => {
    const secret = process.env.MEDIA_URL_SECRET;
    const nullPayload = Buffer.from('null').toString('base64url');
    const sig = sign(nullPayload, secret);
    expect(verifyMediaToken(`${nullPayload}.${sig}`, { mediaId: 7, copy: 'file' })).toEqual({ ok: false, reason: 'malformed' });
  });

  it('verifyMediaToken with no options argument returns a reason instead of throwing', () => {
    const token = signMediaToken({ mediaId: 7, userId: 'user-1', copy: 'file' });
    // Without mediaId, it should fail on signature check because mediaId is undefined
    // Actually, with no mediaId provided, the check `claims.m !== mediaId` will be `claims.m !== undefined`
    // which will be true (since m is a number), so it returns 'mismatch'.
    // The test should be that calling with no argument doesn't throw.
    expect(() => verifyMediaToken(token)).not.toThrow();
    expect(verifyMediaToken(token).ok).toBe(false);
  });
});

describe('mediaUrls', () => {
  it('builds absolute URLs a browser can put in a src attribute', () => {
    expect(mediaUrls('https://api.example.com', 7, () => 'tok')).toEqual({
      file: 'https://api.example.com/data/concerts/media/7/file?t=tok',
      thumb: 'https://api.example.com/data/concerts/media/7/thumb?t=tok',
      // The viewing copy.
      play: 'https://api.example.com/data/concerts/media/7/play?t=tok',
      // The lightbox's copy: a screen-sized photograph, or what `play` is.
      view: 'https://api.example.com/data/concerts/media/7/view?t=tok',
    });
  });

  it('does not double the slash when the base URL has a trailing one', () => {
    expect(mediaUrls('https://api.example.com/', 7, () => 'tok').file)
      .toBe('https://api.example.com/data/concerts/media/7/file?t=tok');
  });

  it('refuses to build a URL with no base configured', () => {
    // Guessing the host from the request puts a localhost URL in a payload the
    // Netlify frontend then cannot load.
    expect(() => mediaUrls('', 7, () => 'tok')).toThrow();
  });

  it('refuses a base URL with no scheme, rather than emitting a relative one', () => {
    // The failure this prevents is invisible where it lands: `api.example.com`
    // produces a relative url, the browser resolves it against the FRONTEND's
    // origin, every tile asks a host that serves no media, and nothing reaches
    // this API to be logged. One loud 500 on the listing is the cheaper answer.
    expect(() => mediaUrls('api.example.com', 7, () => 'tok')).toThrow(/not absolute/i);
  });

  it('refuses a base URL a browser cannot fetch from', () => {
    expect(() => mediaUrls('ftp://api.example.com', 7, () => 'tok')).toThrow(/http or https/i);
  });

  it('names the offending value, because that is what makes it fixable', () => {
    expect(() => mediaUrls('api.example.com', 7, () => 'tok')).toThrow(/api\.example\.com/);
  });

  it('still accepts a plain http base, for a local API', () => {
    expect(mediaUrls('http://localhost:4000', 7, () => 'tok').thumb)
      .toBe('http://localhost:4000/data/concerts/media/7/thumb?t=tok');
  });

  it("puts each copy's own token on its URL", () => {
    // A thumbnail URL must not carry a token that opens the original.
    const urls = mediaUrls('https://api.example.com', 7, (copy) => `tok-${copy}`);
    for (const copy of MEDIA_COPIES) {
      expect(urls[copy]).toBe(`https://api.example.com/data/concerts/media/7/${copy}?t=tok-${copy}`);
    }
  });
});
