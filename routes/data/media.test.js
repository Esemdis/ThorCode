import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import {
  mkdtemp, mkdir, readFile, writeFile, readdir, utimes,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { buildApp, authHeader, installFakePrisma, routeManifest } from '../../test/routeApp.js';
import { signMediaToken, verifyMediaToken as verifyMediaTokenTho917 } from '../../utils/mediaTokens.js';
import { generateShareToken } from '../../utils/mediaShareToken.js';
import {
  buildExif, jpegWithExif, jpegWithGpsTho894, mp4WithLocationTho894,
} from '../../test/exifFixture.js';
import { clipCacheRoot } from '../../utils/mediaPaths.js';
import { clipFiles, parseClipRequest } from '../../utils/mediaClips.js';
import { planScrub, applyPatches } from '../../utils/mediaScrub.js';

// The show locks, from the router's own copy of the queue. The router is
// CommonJS and loads its dependencies through Node's require, so an `import`
// here would get a second instance of the module with a lock table of its own,
// and holding a lock in it would block nothing the router does.
const { acquire } = createRequire(import.meta.url)('../../utils/serialQueue.js');
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
// Whether nothing holds a show's lock right now: taken and handed straight
// back if so, and a timeout rather than a hang if not.
const isFree = (attendanceId) => Promise.race([
  acquire(`attendance:${attendanceId}`).then((release) => { release(); return true; }),
  sleep(100).then(() => false),
]);

let root;

const attendanceRow = {
  id: 1,
  wishlist_id: 5,
  concert_id: 8417,
  wishlist_rel: { user_id: 'user-1' },
  concert_rel: {
    id: 8417, concert_date: new Date('2026-06-12T19:00:00Z'),
    venue: 'Sentrum Scene', city: 'Oslo', country: 'NO',
    // Two setlists on purpose, and they differ: `setlist` is what this band
    // played at THIS show, `band_rel.setlist` is the most recent one we have
    // for them anywhere. The song picker prefers the first and falls back to
    // the second, so a fixture where they matched could not tell them apart.
    bands: [{
      band: 92,
      setlist: { songs: [{ name: 'Stranded', tape: false, cover: null }] },
      band_rel: {
        id: 92,
        name: 'Gojira',
        setlist: { songs: [{ name: 'Flying Whales', tape: false, cover: null }] },
      },
    }],
  },
};

// Seeded and imported once, at module load — not inside beforeEach. Every route
// test file in this repo does it this way (see wishlists.test.js): prisma/client.js
// resolves `prisma` to a `const` the first time anything requires it, so a second
// installFakePrisma() after that first import reassigns globalThis.prisma but never
// reaches the router, which is still holding the very first fake. Re-running
// installFakePrisma and the dynamic import inside beforeEach, as a first draft of
// this file did, made every test after the first append to a stranded mock object
// that mock.calls[0] never saw.
const prisma = installFakePrisma({
  concertAttendance: { findUnique: vi.fn(async () => attendanceRow) },
  concertMedia: {
    findMany: vi.fn(async () => []),
    create: vi.fn(async ({ data }) => ({ id: 1, ...data })),
  },
  mediaShareLink: { findMany: vi.fn(async () => []) },
  mediaAlbumShareLink: { findFirst: vi.fn(async () => null) },
  attendanceMissedBand: { findMany: vi.fn(async () => []) },
});
const router = (await import('./media.js')).default ?? (await import('./media.js'));

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'media-route-'));
  process.env.MEDIA_ROOT = root;
  process.env.MEDIA_URL_SECRET = 'test-media-secret';
  process.env.CALLBACK_URL = 'https://api.example.com';

  // Fresh mock functions on the same fake object each test, rather than a new
  // fake object, for the reason above: the router already holds a reference to
  // this object and reads `.create`/`.findMany` off it at call time, so replacing
  // the methods here reaches it; replacing the object would not.
  prisma.concertAttendance.findUnique = vi.fn(async () => attendanceRow);
  // Reset like the rest: a test that sets this and a later one that relies on
  // it being empty would otherwise pass or fail by file order.
  prisma.concertAttendance.findMany = vi.fn(async () => []);
  prisma.concertMedia.findMany = vi.fn(async () => []);
  prisma.concertMedia.create = vi.fn(async ({ data }) => ({ id: 1, ...data }));
  // Every listing asks which of its files are shared. None are unless a test
  // says so; the sharing tests at the end replace the whole table.
  prisma.mediaShareLink = { findMany: vi.fn(async () => []) };
  // Nor is the night shared as an album; mediaAlbum.test.js covers that.
  prisma.mediaAlbumShareLink = { findFirst: vi.fn(async () => null) };
  // Every act on the bill was seen unless a test says otherwise.
  prisma.attendanceMissedBand = { findMany: vi.fn(async () => []) };
});

const app = () => buildApp(router, '/data/concerts');
// Uploading is admin-only, so every upload here — including the ones that
// are just setup for another route's test — signs in as one.
const admin = { id: 'user-1', role: 'ADMIN' };
// `seed` makes the bytes differ while the file stays a valid JPEG — trailing
// bytes after the end-of-image marker are ignored, and nothing on the server
// decodes these anyway. Needed since uploads are deduplicated by checksum:
// a test about two files has to use two files, not the same one twice.
const jpeg = (seed = '') => Buffer.concat([baseJpeg, Buffer.from(seed)]);
// A video is not text to superagent, so it leaves res.text undefined. The tests
// that compare a video's bytes read them through this instead.
const bytesOf = (req) => req.buffer(true).parse((res, done) => {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => done(null, Buffer.concat(chunks).toString()));
});
// bytesOf, with the bytes kept as bytes: the THO-894 tests compare binary.
const rawBytesTho894 = (req) => req.buffer(true).parse((res, done) => {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => done(null, Buffer.concat(chunks)));
});
const baseJpeg = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a' +
  'HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAA' +
  'AAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==', 'base64');

describe('ids that are not numbers', () => {
  // Each of these declared param(...).isInt() and never read the verdict, so
  // "abc" reached Prisma as NaN and Postgres answered it as a 500. The fake
  // here answers anything, which is why the assertion is that it was never
  // asked rather than what it said.
  it('answer 400 without reaching the database', async () => {
    prisma.concertMedia.findUnique = vi.fn();
    const user = authHeader({ id: 'user-1' });

    await request(app()).get('/data/concerts/attendances/abc/media').set(...user).expect(400);
    await request(app()).get('/data/concerts/bands/abc/media').set(...user).expect(400);
    await request(app()).delete('/data/concerts/media/abc').set(...user).expect(400);

    expect(prisma.concertAttendance.findUnique).not.toHaveBeenCalled();
    expect(prisma.concertAttendance.findMany).not.toHaveBeenCalled();
    expect(prisma.concertMedia.findUnique).not.toHaveBeenCalled();
  });
});

describe('POST /attendances/:id/media', () => {
  it('exposes exactly the expected routes, with auth in front of every one of them', () => {
    // The handler count is part of this on purpose: dropping `auth` or
    // `roleCheck` while touching this file would shrink a number silently
    // otherwise. GET /media/:id/file and /thumb are the exception — they carry
    // their own auth via a signed URL token instead of this middleware, so
    // their count is 1: just the handler, no `auth` or `roleCheck` in front.
    // /play and /view are the same: they are what a <video> and the
    // lightbox's <img> point at, and an element sends no Authorization
    // header. GET /media/share/:token is public by design — the token in its
    // path is the credential — so its 2 is the rate limiter and the handler.
    // The same goes for the two GETs under /album-shares/:token (THO-892).
    expect(routeManifest(router)).toEqual([
      'POST /attendances/:attendanceId/media [7]',
      'GET /attendances/:attendanceId/media [4]',
      'GET /attendances/media [3]',
      'GET /bands/:bandId/media [4]',
      'POST /attendances/:attendanceId/lineup [5]',
      'PATCH /media [11]',
      'PUT /media/:id/clips [5]',
      'DELETE /media/:id [4]',
      'DELETE /media [5]',
      'POST /media/:id/share [6]',
      'GET /media/:id/share [6]',
      'DELETE /media/:id/share [4]',
      'POST /album-shares [3]',
      'DELETE /album-shares [3]',
      'GET /album-shares/:token [2]',
      'GET /media/:id/file [1]',
      'GET /media/:id/play [1]',
      'GET /media/:id/thumb [1]',
      'GET /media/:id/view [1]',
      'GET /media/share/:token [2]',
      'GET /album-shares/:token/media/:id/:which [2]',
    ]);
  });

  it('rejects an unauthenticated upload', async () => {
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(401);
  });

  it('refuses an upload from a plain user', async () => {
    // The archive is one person's. Everyone signed in can look, but only an
    // admin adds to it, and the gate is here rather than in the dialog that
    // hides the button.
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader({ id: 'user-1', role: 'USER' }))
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(403);
  });

  it('refuses an attendance that belongs to someone else', async () => {
    // Attendance carries the owner. Without this check, knowing an integer is
    // enough to write into another account's archive.
    // Not found, with the body a missing one gets: a 403 told the caller the
    // id exists and is somebody else's.
    const res = await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader({ id: 'someone-else', role: 'ADMIN' }))
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(404);
    expect(res.body).toEqual({ success: false, error: 'Attendance not found' });
  });

  // THO-823: a move takes this show's lock and changes its concert. An upload
  // that read the show before the lock and filed by it afterwards put the
  // files in a folder, and a sidecar, for a concert this user no longer has.
  it('asks for a retry when the show was moved to another concert while it waited for the lock', async () => {
    let readsTho823 = 0;
    prisma.concertAttendance.findUnique = vi.fn(async () => {
      readsTho823 += 1;
      return readsTho823 === 1 ? attendanceRow : { ...attendanceRow, concert_id: 9999 };
    });

    const res = await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .attach('files', jpeg(), 'IMG_1.jpg');

    expect(res.status).toBe(409);
    expect(prisma.concertMedia.create).not.toHaveBeenCalled();
    await expect(readdir(join(root, 'archive', 'user-1'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('writes the file into the show folder under the caller subtree', async () => {
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(201);

    const dir = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
    expect(await readdir(dir)).toContain('IMG_1.jpg');
  });

  it('writes a sidecar naming the concert and the band', async () => {
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(201);

    const sidecar = JSON.parse(await readFile(
      join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira', 'concert-media.json'), 'utf8'));
    expect(sidecar).toMatchObject({ concert_id: 8417, user_id: 'user-1' });
    expect(sidecar.files[0]).toMatchObject({ name: 'IMG_1.jpg', band_id: 92, band_name: 'Gojira' });
  });

  it('indexes the file in Postgres with its checksum', async () => {
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(201);

    const { data } = prisma.concertMedia.create.mock.calls[0][0];
    expect(data).toMatchObject({
      attendance_id: 1, band_id: 92, filename: 'IMG_1.jpg', kind: 'PHOTO',
    });
    expect(data.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('lands files untagged when no band is sent, which is the normal case', async () => {
    // A four-band bill cannot be described by one band picked before the files
    // are looked at. Tagging is a separate sweep from the gig view.
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(201);

    expect(prisma.concertMedia.create.mock.calls[0][0].data.band_id).toBeNull();

    const sidecar = JSON.parse(await readFile(
      join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira', 'concert-media.json'), 'utf8'));
    expect(sidecar.files[0]).toMatchObject({ band_id: null, band_name: null, song: null });
  });

  it('refuses a band that is on no bill of any show the user saw that day', async () => {
    // Otherwise a typo files a Gojira photo under a band that was not there,
    // and the band view quietly shows a show the user never saw them at.
    const res = await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '999')
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(400);

    expect(res.body.error).toMatch(/not on the bill of any show you saw that day/);
    expect(prisma.concertMedia.create).not.toHaveBeenCalled();
    expect(await readdir(join(root, 'incoming')).catch(() => [])).toEqual([]);
  });

  it('writes an ignored poster\'s name to the log without its control or invisible characters (THO-1014)', async () => {
    // The route logged the raw `originalname`. multer reads a filename as latin1, so a UTF-8 name
    // (U+202E is e2 80 ae) always arrives as mojibake with C1 control characters in it: that is what
    // this test sees and guards. The invisible-character cases are in mediaPaths.test.js.
    // (`defParamCharset: 'utf8'` on the uploader is a separate, older question: see the PR.)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await request(app())
        .post('/data/concerts/attendances/1/media')
        .set(...authHeader(admin))
        .field('band_id', '92')
        .field('meta', JSON.stringify({ 'VID_1.mp4': { width: 1920, height: 1080, duration_ms: 24000 } }))
        .attach('files', Buffer.from('fake mp4'), { filename: 'VID_1.mp4', contentType: 'video/mp4' })
        .attach('posters', Buffer.from('not a webp'), { filename: 'ev\u202eil\u200b.webp', contentType: 'image/png' })
        .expect(201);
      const line = log.mock.calls.map((c) => c.join(' ')).find((l) => l.includes('[media] poster'));
      expect(line).toBeDefined();
      expect(line).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b\u202a-\u202e]/);
      expect(line).toMatch(/ignored: expected image\/webp/);
    } finally {
      log.mockRestore();
    }
  });

  it('says which show the files landed in', async () => {
    const res = await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(201);

    expect(res.body.data.attendance_id).toBe(1);
  });

  it('refuses a file type no browser renders', async () => {
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .attach('files', Buffer.from('pdf'), { filename: 'a.pdf', contentType: 'application/pdf' })
      .expect(400);
  });

  it('stores the poster the browser sent with a video', async () => {
    const poster = await (await import('sharp')).default(
      { create: { width: 1920, height: 1080, channels: 3, background: '#222' } }).jpeg().toBuffer();

    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .field('meta', JSON.stringify({ 'VID_1.mp4': { width: 1920, height: 1080, duration_ms: 24000 } }))
      .attach('files', Buffer.from('fake mp4'), { filename: 'VID_1.mp4', contentType: 'video/mp4' })
      .attach('posters', poster, { filename: 'VID_1.mp4.webp', contentType: 'image/webp' })
      .expect(201);

    const dir = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
    expect(await readdir(join(dir, '.posters'))).toContain('VID_1.mp4.webp');
  });

  it('leaves no poster temp file behind after storing one', async () => {
    // Posters were read into the heap and unlinked at parse time, all of them
    // at once, before the first byte was written anywhere. Streaming from the
    // temp path instead means the file has to outlive the parse, so the
    // sweep that removes it afterwards is now load-bearing.
    const poster = await (await import('sharp')).default(
      { create: { width: 1920, height: 1080, channels: 3, background: '#222' } }).webp().toBuffer();

    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('meta', JSON.stringify({ 'VID_1.mp4': { width: 1920, height: 1080, duration_ms: 24000 } }))
      .attach('files', Buffer.from('fake mp4'), { filename: 'VID_1.mp4', contentType: 'video/mp4' })
      .attach('posters', poster, { filename: 'VID_1.mp4.webp', contentType: 'image/webp' })
      .expect(201);

    expect(await readdir(join(root, 'incoming')).catch(() => [])).toEqual([]);
  });

  it('ignores a poster that is not a webp frame, and stores the video anyway', async () => {
    // The posters field is the one upload field with no type gate on it. A
    // poster that is not an image costs a placeholder tile; refusing the
    // whole batch would cost the recording it came with.
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('meta', JSON.stringify({ 'VID_1.mp4': { width: 1920, height: 1080, duration_ms: 24000 } }))
      .attach('files', Buffer.from('fake mp4'), { filename: 'VID_1.mp4', contentType: 'video/mp4' })
      .attach('posters', Buffer.from('%PDF-1.4 not a frame'), { filename: 'VID_1.mp4.webp', contentType: 'application/pdf' })
      .expect(201);

    const dir = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
    expect(await readdir(dir)).toContain('VID_1.mp4');
    expect(await readdir(join(dir, '.posters')).catch(() => [])).toEqual([]);
    expect(await readdir(join(root, 'incoming')).catch(() => [])).toEqual([]);
  });

  it('takes duration and dimensions from the browser, since there is no ffprobe', async () => {
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .field('meta', JSON.stringify({ 'VID_1.mp4': { width: 1920, height: 1080, duration_ms: 24000 } }))
      .attach('files', Buffer.from('fake mp4'), { filename: 'VID_1.mp4', contentType: 'video/mp4' })
      .expect(201);

    expect(prisma.concertMedia.create.mock.calls[0][0].data)
      .toMatchObject({ kind: 'VIDEO', width: 1920, height: 1080, duration_ms: 24000 });
  });

  it('stores a video with no poster rather than refusing the upload', async () => {
    // Extraction can fail in the browser. Refusing the file would mean losing
    // it to protect a thumbnail, which is exactly backwards for a backup.
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .attach('files', Buffer.from('fake mp4'), { filename: 'VID_1.mp4', contentType: 'video/mp4' })
      .expect(201);

    expect(prisma.concertMedia.create).toHaveBeenCalled();
  });

  it('stores the capture time a video arrived with', async () => {
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .field('meta', JSON.stringify({
        'VID_1.mp4': { width: 1920, height: 1080, duration_ms: 82_536, captured_at: '2026-06-12T19:54:41.000Z' },
      }))
      .attach('files', Buffer.from('fake mp4'), { filename: 'VID_1.mp4', contentType: 'video/mp4' })
      .expect(201);

    expect(prisma.concertMedia.create.mock.calls[0][0].data)
      .toMatchObject({ taken_at: new Date('2026-06-12T19:54:41.000Z') });
  });

  it('refuses to store a capture time from a different week', async () => {
    // The client is the source of this value, so the check runs again here. A
    // time that contradicts its own show would misplace every other clip that
    // night relative to it, not only itself.
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .field('meta', JSON.stringify({ 'VID_1.mp4': { captured_at: '2026-09-20T13:57:16.000Z' } }))
      .attach('files', Buffer.from('fake mp4'), { filename: 'VID_1.mp4', contentType: 'video/mp4' })
      .expect(201);

    expect(prisma.concertMedia.create.mock.calls[0][0].data).toMatchObject({ taken_at: null });
  });

  it('writes the capture time into the sidecar as well as the row', async () => {
    // The sidecar is the record of truth a rebuild reads back, so a time that
    // reached only the database would vanish the next time the archive was
    // rebuilt from disk.
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .field('meta', JSON.stringify({ 'VID_1.mp4': { captured_at: '2026-06-12T19:54:41.000Z' } }))
      .attach('files', Buffer.from('fake mp4'), { filename: 'VID_1.mp4', contentType: 'video/mp4' })
      .expect(201);

    const sidecar = JSON.parse(await readFile(
      join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira', 'concert-media.json'), 'utf8'));
    expect(sidecar.files.find((f) => f.name === 'VID_1.mp4').taken_at)
      .toBe('2026-06-12T19:54:41.000Z');
  });

  it('believes a photograph about itself and not the browser about it', async () => {
    // The only capture time a browser could offer for a still is
    // File.lastModified, and that was measured on a gig out of Google Photos:
    // it was the download time, and the parallel download had reordered it. So
    // a client-sent time is still ignored here — the EXIF inside the file is
    // what counts, and this JPEG carries none.
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .field('meta', JSON.stringify({ 'IMG_1.jpg': { captured_at: '2026-06-12T19:54:41.000Z' } }))
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(201);

    expect(prisma.concertMedia.create.mock.calls[0][0].data).toMatchObject({ taken_at: null });
  });

  it('reads a photograph\'s capture time out of its own EXIF', async () => {
    // End to end through real sharp: a real JPEG with a real APP1 segment. The
    // stamp is local wall-clock at +02:00 and has to come back as UTC, which is
    // the whole difficulty — stored naively it would be two hours early, and
    // two hours inside a three-hour concert sorts an encore ahead of the opener.
    const withExif = jpegWithExif(jpeg(), buildExif({
      original: '2026:06:12 21:38:28', offset: '+02:00',
    }));
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .attach('files', withExif, 'IMG_2.jpg')
      .expect(201);

    expect(prisma.concertMedia.create.mock.calls[0][0].data.taken_at)
      .toEqual(new Date('2026-06-12T19:38:28.000Z'));
  });

  it('writes a photograph\'s capture time into the sidecar too', async () => {
    // The sidecar is the record of truth and the rebuild reads it back, so a
    // time that lands only in Postgres is a time the next rebuild discards.
    const withExif = jpegWithExif(jpeg(), buildExif({
      original: '2026:06:12 21:38:28', offset: '+02:00',
    }));
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .attach('files', withExif, 'IMG_3.jpg')
      .expect(201);

    const sidecar = JSON.parse(await readFile(
      join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira', 'concert-media.json'), 'utf8',
    ));
    expect(sidecar.files.find((f) => f.name === 'IMG_3.jpg').taken_at)
      .toBe('2026-06-12T19:38:28.000Z');
  });

  it('refuses an EXIF stamp that contradicts its own show', async () => {
    // A camera whose clock was never set writes a plausible-looking date years
    // away. Believed, it would drag that photograph to one end of every gallery
    // it appears in.
    const wrongClock = jpegWithExif(jpeg(), buildExif({
      original: '2019:01:01 12:00:00', offset: '+02:00',
    }));
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .attach('files', wrongClock, 'IMG_4.jpg')
      .expect(201);

    expect(prisma.concertMedia.create.mock.calls[0][0].data).toMatchObject({ taken_at: null });
  });

  it('ignores a duration the client made up', async () => {
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .field('meta', JSON.stringify({ 'VID_1.mp4': { duration_ms: 'banana', width: -5 } }))
      .attach('files', Buffer.from('fake mp4'), { filename: 'VID_1.mp4', contentType: 'video/mp4' })
      .expect(201);

    expect(prisma.concertMedia.create.mock.calls[0][0].data)
      .toMatchObject({ duration_ms: null, width: null });
  });

  it('does not overwrite a file of the same name already in the show', async () => {
    prisma.concertMedia.findMany.mockResolvedValue([{ filename: 'IMG_1.jpg' }]);
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(201);

    expect(prisma.concertMedia.create.mock.calls[0][0].data.filename).toBe('IMG_1 (2).jpg');
  });

  it('keeps a poster attached to its video when the name collides', async () => {
    // The stored name gets a ' (2)' suffix while the poster still carries the
    // original. Pairing after the fact by stored name loses the poster and says
    // nothing about it.
    prisma.concertMedia.findMany.mockResolvedValue([{ filename: 'VID_1.mp4' }]);
    const poster = await (await import('sharp')).default(
      { create: { width: 1920, height: 1080, channels: 3, background: '#333' } }).jpeg().toBuffer();

    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .attach('files', Buffer.from('fake mp4'), { filename: 'VID_1.mp4', contentType: 'video/mp4' })
      .attach('posters', poster, { filename: 'VID_1.mp4.webp', contentType: 'image/webp' })
      .expect(201);

    expect(prisma.concertMedia.create.mock.calls[0][0].data.filename).toBe('VID_1 (2).mp4');
    const dir = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
    expect(await readdir(join(dir, '.posters'))).toContain('VID_1 (2).mp4.webp');
  });

  it('accepts several files in one request', async () => {
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .attach('files', jpeg('a'), 'IMG_1.jpg')
      .attach('files', jpeg('b'), 'IMG_2.jpg')
      .expect(201);

    expect(prisma.concertMedia.create).toHaveBeenCalledTimes(2);
  });

  it('suffixes the second of two identically-named files in the same request', async () => {
    // Pinning this because it is easy to get backwards: `taken` has to grow as
    // the batch is processed, not just be seeded once from what already
    // existed before the request arrived.
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      // Two different photographs that happen to share a name, which is
      // what two phones both writing IMG_0001.jpg looks like. Identical bytes
      // would be deduplicated instead, which is a different test.
      .attach('files', jpeg('a'), 'IMG_1.jpg')
      .attach('files', jpeg('b'), 'IMG_1.jpg')
      .expect(201);

    expect(prisma.concertMedia.create.mock.calls[0][0].data.filename).toBe('IMG_1.jpg');
    expect(prisma.concertMedia.create.mock.calls[1][0].data.filename).toBe('IMG_1 (2).jpg');

    const dir = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
    const files = await readdir(dir);
    expect(files).toContain('IMG_1.jpg');
    expect(files).toContain('IMG_1 (2).jpg');
  });

  it('leaves the archive untouched when a file partway through the batch is unsupported', async () => {
    // Probed directly: before the batch was validated up front, a bad third
    // file of four still left the first two renamed into the show folder and
    // inserted into Postgres, because the loop only discovered the bad type
    // when it got there. Validating every file's type before the first rename
    // is what keeps a rejected batch from partially landing.
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .attach('files', jpeg(), 'IMG_1.jpg')
      .attach('files', jpeg(), 'IMG_2.jpg')
      .attach('files', Buffer.from('pdf'), { filename: 'bad.pdf', contentType: 'application/pdf' })
      .attach('files', jpeg(), 'IMG_4.jpg')
      .expect(400);

    expect(prisma.concertMedia.create).not.toHaveBeenCalled();
    // The show folder is never created for a batch that is rejected outright.
    await expect(readdir(join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira')))
      .rejects.toThrow();
  });

  it('refuses a request whose meta field is not valid JSON, rather than 500ing on it', async () => {
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .field('meta', '{not json')
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(400);

    expect(prisma.concertMedia.create).not.toHaveBeenCalled();
  });

  // THO-1005: `null` parses, and the per-file read of `meta[name]` then threw a
  // TypeError that answered 500. The other JSON values did not throw: they gave
  // `undefined` per file and the upload went ahead with no metadata, which hid
  // a client that was sending the wrong thing.
  it.each(['null', '[]', '5', '"x"', 'true'])('refuses a meta field that is %s, not an object of per-file metadata', async (meta) => {
    const res = await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .field('meta', meta)
      .attach('files', jpeg(), 'IMG_1.jpg');

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('meta must be a JSON object keyed by file name');
    expect(prisma.concertMedia.create).not.toHaveBeenCalled();
    // The batch's temp files are removed, as for the invalid-JSON refusal.
    expect(await readdir(join(root, 'incoming')).catch(() => [])).toEqual([]);
  });

  it('answers 409, not 500, when the show\'s sidecar has a null entry, and sweeps the temp files (THO-1124)', async () => {
    // A hand edit left `files: [null]`; upsertFile then threw a TypeError that
    // came back as a 500 with no hint of what to fix.
    const dir = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
    await mkdir(dir, { recursive: true });
    // Owned by this show: a sidecar naming another concert would send the
    // upload to a different folder and never reach it.
    await writeFile(join(dir, 'concert-media.json'), JSON.stringify({
      version: 1, concert_id: 8417, user_id: 'user-1', files: [null],
    }));

    const res = await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(409);

    expect(res.body.error).toMatch(/concert-media\.json for this show is malformed \(files holds an entry that is not an object\)/);
    expect(res.body.error).not.toContain(root);
    expect(prisma.concertMedia.create).not.toHaveBeenCalled();
    expect(await readdir(join(root, 'incoming')).catch(() => [])).toEqual([]);
  });

  it('keeps the sidecar in step with disk when a later file in the batch fails to insert', async () => {
    // Probed directly: forcing the second file's insert to throw used to leave
    // its bytes renamed into the show folder and the first file's row in
    // Postgres with no sidecar written at all, because writeSidecar only ran
    // after the whole loop finished. A sidecar-trusting rebuild would have
    // silently dropped the first file and never known about the second.
    prisma.concertMedia.create
      .mockImplementationOnce(async ({ data }) => ({ id: 1, ...data }))
      .mockImplementationOnce(async () => { throw new Error('insert failed'); });

    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .attach('files', jpeg('a'), 'IMG_1.jpg')
      .attach('files', jpeg('b'), 'IMG_2.jpg')
      .expect(500);

    const dir = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
    const files = await readdir(dir);
    expect(files).toContain('IMG_1.jpg');
    expect(files).not.toContain('IMG_2.jpg');

    const sidecar = JSON.parse(await readFile(join(dir, 'concert-media.json'), 'utf8'));
    expect(sidecar.files.map((f) => f.name)).toEqual(['IMG_1.jpg']);
  });

  it('slugs a filename with characters SMB rejects before writing it', async () => {
    // The archive share is mounted over SMB, which is stricter than ext4 about
    // path characters. Every other path segment already goes through
    // slugSegment; an unslugged browser filename would write cleanly in this
    // suite's tmp dir and then fail on the real mount, taking the batch with it.
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .attach('files', jpeg(), 'a:b?c*.jpg')
      .expect(201);

    const data = prisma.concertMedia.create.mock.calls[0][0].data;
    expect(data.filename).toBe('a-b-c-.jpg');
    expect(data.rel_path.endsWith('a-b-c-.jpg')).toBe(true);

    const dir = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
    expect(await readdir(dir)).toContain('a-b-c-.jpg');
  });

  it('stores nothing at all for a dimension too big for the column, rather than a plausible lie', async () => {
    // asInt already refused a negative or non-numeric value; this is the
    // missing half. A value like 9e12 sails through both checks and then fails
    // at insert time, turning a bad number into a 500 with the file already
    // renamed onto disk — so it must not reach Prisma.
    //
    // It becomes null rather than INT32_MAX because the sidecar is the record
    // of truth. Clamped, duration_ms: 1e300 was written as 2147483647 and read
    // back out as a genuine 24.9-day video that every consumer believed. null
    // is what this function already returns for every other unusable value,
    // what the schema permits, and what planRebuild round-trips.
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .field('meta', JSON.stringify({ 'VID_1.mp4': { width: 9e12, height: 1080, duration_ms: 1e300 } }))
      .attach('files', Buffer.from('fake mp4'), { filename: 'VID_1.mp4', contentType: 'video/mp4' })
      .expect(201);

    expect(prisma.concertMedia.create.mock.calls[0][0].data)
      .toMatchObject({ width: null, height: 1080, duration_ms: null });

    const sidecar = JSON.parse(await readFile(
      join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira', 'concert-media.json'), 'utf8'));
    expect(sidecar.files[0]).toMatchObject({ width: null, duration_ms: null });
  });

  it('does not overwrite a file someone put in the show folder by hand', async () => {
    // Probed: `taken` was built from the sidecar and the DB rows and never from
    // the directory, so a file in neither index was invisible to uniqueFilename
    // and the rename went straight over it — 201, no suffix, no warning.
    // Decision 1 says the folder must be usable in a file browser by someone
    // who has never heard of this app, which makes dropping a file into it the
    // sanctioned use, not an abuse.
    const dir = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'IMG_1.jpg'), 'THE-ONLY-COPY-OF-A-PHOTOGRAPH');

    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(201);

    expect(prisma.concertMedia.create.mock.calls[0][0].data.filename).toBe('IMG_1 (2).jpg');
    expect(await readFile(join(dir, 'IMG_1.jpg'), 'utf8')).toBe('THE-ONLY-COPY-OF-A-PHOTOGRAPH');
  });

  it('refuses a show whose date is not confirmed yet instead of filing it under 1970', async () => {
    // Concert.concert_date is nullable and dateOnly(null) is the epoch, so
    // these landed in '1970-01-01 Oslo - Gojira' and indexed cleanly. GET
    // /bands/:bandId/media then filtered them straight back out — it drops
    // null-dated attendances on purpose, because 1970 wrecks first_year and
    // the sparkline — leaving them permanently invisible on the feature's main
    // surface. The two routes have to make the same call.
    prisma.concertAttendance.findUnique = vi.fn(async () => ({
      ...attendanceRow,
      concert_rel: { ...attendanceRow.concert_rel, concert_date: null },
    }));

    const res = await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(400);

    expect(res.body.error).toMatch(/no confirmed date/i);
    expect(prisma.concertMedia.create).not.toHaveBeenCalled();
    await expect(readdir(join(root, 'archive', 'user-1'))).rejects.toThrow();
  });
});

describe('an upload carrying a band_id that is not a band id', () => {
  it('refuses a non-numeric band_id as the bad request it is', async () => {
    // The client sent the string "null" for a support act with no Band row:
    // truthy, so it was appended, then parseInt'd to NaN here. NaN is on no
    // bill, so it came back as "That band is not on this bill" — an answer
    // about the band that was nothing to do with what went wrong.
    const res = await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', 'null')
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(400);

    expect(res.body.error).toMatch(/validation/i);
    expect(prisma.concertMedia.create).not.toHaveBeenCalled();
  });

  it('leaves no temp file behind when it refuses one', async () => {
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', 'null')
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(400);

    expect(await readdir(join(root, 'incoming')).catch(() => [])).toEqual([]);
  });

  it('still takes an upload with no band at all', async () => {
    // The common case: uploading is deliberately untagged, and the sweep in
    // the gig view is where a band gets chosen.
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(201);
  });
});

describe('an upload tagged with an act from another stage that day', () => {
  // A festival day is one concert row per act, and the dialog uploads to
  // whichever row it was opened from. Tagging a file with an act from another
  // stage moves it into that act's show, so an upload naming the same act
  // files it there to begin with, by the same rule: the two paths must agree
  // on where a photograph of a band lives.
  const alcestShow = {
    ...attendanceRow,
    id: 2,
    concert_id: 8418,
    concert_rel: {
      id: 8418, concert_date: new Date('2026-06-12T15:30:00Z'),
      venue: 'Sentrum Scene', city: 'Oslo', country: 'NO', metadata: null,
      bands: [{ band: 501, setlist: null, band_rel: { id: 501, name: 'Alcest', setlist: null } }],
    },
  };

  beforeEach(() => {
    prisma.concertAttendance.findUnique = vi.fn(async ({ where }) => (where.id === 2 ? alcestShow : attendanceRow));
    prisma.concertAttendance.findMany = vi.fn(async () => [{ id: 2, concert_rel: alcestShow.concert_rel }]);
  });

  const upload = (bandId = '501') => request(app())
    .post('/data/concerts/attendances/1/media')
    .set(...authHeader(admin))
    .field('band_id', bandId)
    .attach('files', jpeg(), 'IMG_1.jpg');

  it('files them in the show whose bill has the band, and says so', async () => {
    const res = await upload().expect(201);

    expect(res.body.data.attendance_id).toBe(2);
    const { data } = prisma.concertMedia.create.mock.calls[0][0];
    expect(data).toMatchObject({ attendance_id: 2, band_id: 501 });
    expect(data.rel_path).toBe('user-1/2026-06-12 Oslo - Alcest/IMG_1.jpg');
  });

  it('writes that show\'s sidecar, with the band named from that show\'s bill', async () => {
    await upload().expect(201);

    const sidecar = JSON.parse(await readFile(
      join(root, 'archive', 'user-1', '2026-06-12 Oslo - Alcest', 'concert-media.json'), 'utf8'));
    expect(sidecar).toMatchObject({ concert_id: 8418, user_id: 'user-1' });
    expect(sidecar.files[0]).toMatchObject({ name: 'IMG_1.jpg', band_id: 501, band_name: 'Alcest' });
    // And nothing at all for the show it was posted to.
    expect(await readdir(join(root, 'archive', 'user-1'))).toEqual(['2026-06-12 Oslo - Alcest']);
  });

  it('looks only among the caller\'s own shows with the band on the bill', async () => {
    await upload().expect(201);

    expect(prisma.concertAttendance.findMany.mock.calls[0][0].where).toEqual({
      wishlist_rel: { user_id: 'user-1' },
      concert_rel: { bands: { some: { band: 501 } } },
    });
  });

  it('refuses an act whose show that day was in another city, and keeps no temp file', async () => {
    prisma.concertAttendance.findMany = vi.fn(async () => [
      { id: 2, concert_rel: { ...alcestShow.concert_rel, city: 'Bergen' } },
    ]);

    const res = await upload().expect(400);

    expect(res.body.error).toMatch(/not on the bill of any show you saw that day/);
    expect(prisma.concertMedia.create).not.toHaveBeenCalled();
    expect(await readdir(join(root, 'incoming')).catch(() => [])).toEqual([]);
  });

  it('looks no further for a band already on the bill of the show posted to', async () => {
    const res = await upload('92').expect(201);

    expect(prisma.concertAttendance.findMany).not.toHaveBeenCalled();
    expect(res.body.data.attendance_id).toBe(1);
  });

  it('holds the lock of the show the files land in, not the one posted to', async () => {
    // Filenames in a folder are chosen under that show's lock. Keyed by the
    // show in the URL, a routed upload and one made straight to the act's own
    // show could both pick IMG_1.jpg, and the second rename would overwrite
    // the first.
    const release = await acquire('attendance:2');
    let pending;
    try {
      pending = upload().then((r) => r);
      // Up to the lock: the show posted to and the one found are both read...
      await vi.waitFor(() => expect(prisma.concertAttendance.findUnique).toHaveBeenCalledTimes(2));
      await sleep(30);
      // ...and the read that comes straight after taking it has not happened.
      expect(prisma.concertMedia.findMany).not.toHaveBeenCalled();
    } finally {
      release();
    }
    expect((await pending).status).toBe(201);
  });
});

describe('POST /attendances/:id/lineup', () => {
  // Linking a support act to a concert so photographs can be tagged to them.
  // ConcertMedia.band_id is a foreign key, so an act that exists only as a
  // string in the scraped lineup has nothing to point at until this runs.
  const withLineup = (names) => ({
    ...attendanceRow,
    concert_rel: { ...attendanceRow.concert_rel, metadata: JSON.stringify(names) },
  });

  beforeEach(() => {
    prisma.band = {
      findMany: vi.fn(async () => []),
      create: vi.fn(async ({ data }) => ({ id: 501, ...data })),
    };
    prisma.concertBandReference = {
      createMany: vi.fn(async ({ data }) => ({ count: data.length })),
    };
    prisma.concertAttendance.findUnique = vi.fn(async () => withLineup(['Gojira', 'Svalbard']));
  });

  it('creates the band and puts it on that concert\'s bill', async () => {
    const res = await request(app())
      .post('/data/concerts/attendances/1/lineup')
      .set(...authHeader(admin))
      .send({ name: 'Svalbard' })
      .expect(201);

    expect(prisma.band.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ name: 'Svalbard' }),
    }));
    // skipDuplicates: two presses of the same pill both found no link, and
    // the second create failed on the unique key as a 500.
    expect(prisma.concertBandReference.createMany).toHaveBeenCalledWith({
      data: [{ concert: 8417, band: 501 }],
      skipDuplicates: true,
    });
    expect(res.body.data).toMatchObject({ band: { id: 501, name: 'Svalbard' }, created: true });
  });

  it('reuses a band that already exists rather than making a second row', async () => {
    // Band.name is unique and the table is shared by every account, so a
    // second "Svalbard" is not merely untidy — it is a row that cannot be
    // written. Matched canonically, the same comparison enrich-lineup uses.
    prisma.band.findMany = vi.fn(async () => [{ id: 44, name: 'Svalbard' }]);
    prisma.concertAttendance.findUnique = vi.fn(async () => withLineup(['Svalbard (UK)']));

    const res = await request(app())
      .post('/data/concerts/attendances/1/lineup')
      .set(...authHeader(admin))
      .send({ name: 'Svalbard (UK)' })
      .expect(201);

    expect(prisma.band.create).not.toHaveBeenCalled();
    expect(res.body.data).toMatchObject({ band: { id: 44 }, created: false });
  });

  it('picks the oldest row when two bands share a name, the same one /bulk picks', async () => {
    // With no orderBy the database may answer in any order; this fake does.
    const lineupDuplicateRows = [{ id: 77, name: 'SVALBARD' }, { id: 44, name: 'Svalbard' }];
    prisma.band.findMany = vi.fn(async ({ orderBy } = {}) => (orderBy?.id === 'asc'
      ? [...lineupDuplicateRows].sort((a, b) => a.id - b.id)
      : lineupDuplicateRows));

    const res = await request(app())
      .post('/data/concerts/attendances/1/lineup')
      .set(...authHeader(admin))
      .send({ name: 'Svalbard' })
      .expect(201);

    expect(res.body.data).toMatchObject({ band: { id: 44 }, created: false });
  });

  it('refuses a name the scraper never said played that night', async () => {
    // Without this, one account could put any band on any concert's bill —
    // and the bill is shared with everyone else who attended, feeds their
    // bands-seen counts, and decides what the map shows.
    const res = await request(app())
      .post('/data/concerts/attendances/1/lineup')
      .set(...authHeader(admin))
      .send({ name: 'Metallica' })
      .expect(400);

    expect(res.body.error).toMatch(/lineup/i);
    expect(prisma.band.create).not.toHaveBeenCalled();
  });

  it('says so without linking twice when the act is already on the bill', async () => {
    prisma.band.findMany = vi.fn(async () => [{ id: 92, name: 'Gojira' }]);
    const res = await request(app())
      .post('/data/concerts/attendances/1/lineup')
      .set(...authHeader(admin))
      .send({ name: 'Gojira' })
      .expect(201);

    expect(prisma.concertBandReference.createMany).not.toHaveBeenCalled();
    expect(res.body.data).toMatchObject({ band: { id: 92 }, created: false });
  });

  it('is admin-only, because the bill it changes is everyone\'s', async () => {
    await request(app())
      .post('/data/concerts/attendances/1/lineup')
      .set(...authHeader({ id: 'user-1', role: 'USER' }))
      .send({ name: 'Svalbard' })
      .expect(403);
  });

  it('refuses a show that is not the caller\'s', async () => {
    // Not found, with the body a missing one gets: a 403 told the caller the
    // id exists and is somebody else's.
    const res = await request(app())
      .post('/data/concerts/attendances/1/lineup')
      .set(...authHeader({ id: 'someone-else', role: 'ADMIN' }))
      .send({ name: 'Svalbard' })
      .expect(404);
    expect(res.body).toEqual({ success: false, error: 'Attendance not found' });
  });

  it('stores the cleaned name, not the scraper\'s spelling of it', async () => {
    // "Counterparts266K Followers" would become a permanent row in a table
    // every account shares.
    prisma.concertAttendance.findUnique = vi.fn(async () => withLineup(['Counterparts266K Followers']));
    await request(app())
      .post('/data/concerts/attendances/1/lineup')
      .set(...authHeader(admin))
      .send({ name: 'Counterparts266K Followers' })
      .expect(201);

    expect(prisma.band.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ name: 'Counterparts' }),
    }));
  });
});

describe('two uploads racing into one show', () => {
  it('keeps both files when they arrive at the same time under the same name', async () => {
    // The filename was chosen from a snapshot — existing rows, readdir, the
    // sidecar — read with no lock, and the rename onto it is an unconditional
    // overwrite. Two requests that both read before either wrote picked the
    // same name; the second replaced the first's bytes, then failed its
    // insert on @@unique([attendance_id, filename]) and unlinked the file it
    // had just written over. Result: no bytes on disk, a row and a sidecar
    // entry both claiming the photograph exists, and the first client told
    // 201. This is the retrying-client case, which a flaky home connection
    // produces on its own.
    const seen = [];
    prisma.concertMedia.create = vi.fn(async ({ data }) => {
      // Widen the window the same way a real insert does, and record which
      // name each request settled on.
      await new Promise((r) => setTimeout(r, 15));
      seen.push(data.filename);
      return { id: seen.length, ...data };
    });

    const send = (seed) => request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .attach('files', jpeg(seed), 'IMG_1.jpg');

    const [a, b] = await Promise.all([send('a'), send('b')]);
    expect([a.status, b.status]).toEqual([201, 201]);

    // Two distinct names, and both sets of bytes still on disk.
    expect(new Set(seen).size).toBe(2);
    const dir = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
    const onDisk = (await readdir(dir)).filter((n) => n.endsWith('.jpg'));
    expect(onDisk).toHaveLength(2);
  });
});

describe('the same file uploaded twice', () => {
  // The checksum has always been computed and stored, and until now was only
  // ever used as a thumbnail cache key. Nothing compared it, so a second
  // upload of a photograph already in the archive was stored again under
  // "IMG_1 (2).jpg" — a second copy on disk, a second row, a second sidecar
  // entry and a second file synced to Drive, with nothing said about it.
  const sha = (buf) => createHash('sha256').update(buf).digest('hex');

  it('refuses bytes the show already has instead of storing them again', async () => {
    prisma.concertMedia.findMany = vi.fn(async () => [
      { filename: 'IMG_first.jpg', rel_path: 'user-1/2026-06-12 Oslo - Gojira/IMG_first.jpg', sha256: sha(jpeg()) },
    ]);
    // The original is on disk: a row whose file is gone is a repair, not a
    // duplicate (THO-1006).
    const firstDir = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
    await mkdir(firstDir, { recursive: true });
    await writeFile(join(firstDir, 'IMG_first.jpg'), jpeg());

    const res = await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .attach('files', jpeg(), 'IMG_again.jpg')
      .expect(201);

    expect(res.body.data.created).toHaveLength(0);
    expect(res.body.data.duplicates).toEqual(['IMG_again.jpg']);
    expect(prisma.concertMedia.create).not.toHaveBeenCalled();
  });

  it('leaves no bytes behind in the show folder when it refuses one', async () => {
    // The temp file has to go too. A skipped upload that still wrote into the
    // archive would be found by the next rebuild as a file no sidecar
    // mentions — drift created by the very check meant to prevent it.
    prisma.concertMedia.findMany = vi.fn(async () => [
      { filename: 'IMG_first.jpg', rel_path: 'x', sha256: sha(jpeg()) },
    ]);
    // The original is on disk (THO-1006): without it this would be a repair.
    await mkdir(join(root, 'archive'), { recursive: true });
    await writeFile(join(root, 'archive', 'x'), jpeg());

    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .attach('files', jpeg(), 'IMG_again.jpg')
      .expect(201);

    const dir = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
    const present = await readdir(dir).catch(() => []);
    expect(present).not.toContain('IMG_again.jpg');
    expect(await readdir(join(root, 'incoming')).catch(() => [])).toEqual([]);
  });

  it('takes the same bytes under two names in one batch only once', async () => {
    // The client dedupes on name and size, so the same photograph re-exported
    // under a different name arrives here as two parts of one request. The
    // database has nothing to compare against yet for the second one.
    const res = await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .attach('files', jpeg(), 'IMG_1.jpg')
      .attach('files', jpeg(), 'IMG_1_copy.jpg')
      .expect(201);

    expect(res.body.data.created).toHaveLength(1);
    expect(res.body.data.duplicates).toEqual(['IMG_1_copy.jpg']);
  });

  it('still takes a genuinely different file of the same name', async () => {
    // Name collisions are not duplicates. Two phones both write IMG_0001.jpg,
    // and the suffixing that already handles that must not be mistaken for
    // this.
    prisma.concertMedia.findMany = vi.fn(async () => [
      { filename: 'IMG_1.jpg', rel_path: 'x', sha256: 'a-different-file-entirely' },
    ]);

    const res = await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(201);

    expect(res.body.data.created).toHaveLength(1);
    expect(res.body.data.duplicates).toEqual([]);
  });
});

describe('a batch that fails partway, then is retried (THO-980)', () => {
  // A poster comes from the uploading browser and cannot be made again
  // (nothing here decodes video), so the one request that carries it is the
  // only chance to keep it. A throw in the file loop used to skip the poster
  // step and sweep every poster temp file, and the retry then skipped the
  // already-landed videos as duplicates without looking at their posters.
  const sha = (buf) => createHash('sha256').update(buf).digest('hex');
  const showDirTho980 = () => join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
  const posterBytesTho980 = async (colour) => (await import('sharp')).default(
    { create: { width: 64, height: 36, channels: 3, background: colour } }).webp().toBuffer();
  const videoBytesTho980 = (name) => Buffer.from(`fake mp4 of ${name}`);
  const postersOfTho980 = async () => (
    await readdir(join(showDirTho980(), '.posters')).catch(() => [])).sort();
  const incomingOfTho980 = () => readdir(join(root, 'incoming'));

  // Stateful for this describe only: the rows request 1 writes have to be what
  // request 2's duplicate check reads back.
  const statefulRowsTho980 = ({ failOnCreate } = {}) => {
    const rows = [];
    let creates = 0;
    prisma.concertMedia.create = vi.fn(async ({ data }) => {
      creates += 1;
      if (creates === failOnCreate) throw new Error('database went away');
      const row = { id: rows.length + 1, ...data };
      rows.push(row);
      return row;
    });
    prisma.concertMedia.findMany = vi.fn(async () => rows.map((r) => ({ ...r })));
    return rows;
  };

  const uploadVideosTho980 = (names, posterBuf) => {
    let req = request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92');
    for (const n of names) {
      req = req.attach('files', videoBytesTho980(n), { filename: n, contentType: 'video/mp4' });
    }
    for (const n of names) {
      req = req.attach('posters', posterBuf, { filename: `${n}.webp`, contentType: 'image/webp' });
    }
    return req;
  };

  it('keeps the posters of the videos that landed when the third of three fails, so a retry ends with all three', async () => {
    statefulRowsTho980({ failOnCreate: 3 });
    const names = ['VID_1.mp4', 'VID_2.mp4', 'VID_3.mp4'];
    const poster = await posterBytesTho980('#333');

    await uploadVideosTho980(names, poster).expect(500);
    expect(await postersOfTho980()).toEqual(['VID_1.mp4.webp', 'VID_2.mp4.webp']);

    const res = await uploadVideosTho980(names, poster).expect(201);
    expect(res.body.data.duplicates).toEqual(['VID_1.mp4', 'VID_2.mp4']);
    expect(await postersOfTho980()).toEqual(['VID_1.mp4.webp', 'VID_2.mp4.webp', 'VID_3.mp4.webp']);
    expect(await incomingOfTho980()).toEqual([]);
  });

  it('stores the poster sent with a retried video whose own poster was lost', async () => {
    // The state a failed batch left behind before the fix: the row and the
    // video are there, the poster is not.
    const rows = [{
      id: 1, filename: 'VID_1.mp4', rel_path: 'user-1/2026-06-12 Oslo - Gojira/VID_1.mp4',
      sha256: sha(videoBytesTho980('VID_1.mp4')),
    }];
    prisma.concertMedia.findMany = vi.fn(async () => rows);
    // The original is on disk (THO-1006): without it this would be a repair.
    await mkdir(showDirTho980(), { recursive: true });
    await writeFile(join(showDirTho980(), 'VID_1.mp4'), videoBytesTho980('VID_1.mp4'));

    const res = await uploadVideosTho980(['VID_1.mp4'], await posterBytesTho980('#333')).expect(201);

    expect(res.body.data.duplicates).toEqual(['VID_1.mp4']);
    expect(res.body.data.created).toEqual([]);
    expect(prisma.concertMedia.create).not.toHaveBeenCalled();
    expect(await postersOfTho980()).toEqual(['VID_1.mp4.webp']);
    expect(await incomingOfTho980()).toEqual([]);
  });

  it('leaves a stored poster alone when a duplicate video arrives with another', async () => {
    const rows = [{
      id: 1, filename: 'VID_1.mp4', rel_path: 'user-1/2026-06-12 Oslo - Gojira/VID_1.mp4',
      sha256: sha(videoBytesTho980('VID_1.mp4')),
    }];
    prisma.concertMedia.findMany = vi.fn(async () => rows);
    const stored = await posterBytesTho980('#ff0000');
    await mkdir(join(showDirTho980(), '.posters'), { recursive: true });
    await writeFile(join(showDirTho980(), 'VID_1.mp4'), videoBytesTho980('VID_1.mp4'));
    await writeFile(join(showDirTho980(), '.posters', 'VID_1.mp4.webp'), stored);

    await uploadVideosTho980(['VID_1.mp4'], await posterBytesTho980('#0000ff')).expect(201);

    expect(await readFile(join(showDirTho980(), '.posters', 'VID_1.mp4.webp'))).toEqual(stored);
    expect(await incomingOfTho980()).toEqual([]);
  });

  it('clears every poster temp file when a batch fails partway', async () => {
    statefulRowsTho980({ failOnCreate: 2 });

    await uploadVideosTho980(['VID_1.mp4', 'VID_2.mp4'], await posterBytesTho980('#333')).expect(500);

    expect(await incomingOfTho980()).toEqual([]);
  });

  it('still returns 201 when the poster sent with a retried duplicate is not an image', async () => {
    const rows = [{
      id: 1, filename: 'VID_1.mp4', rel_path: 'user-1/2026-06-12 Oslo - Gojira/VID_1.mp4',
      sha256: sha(videoBytesTho980('VID_1.mp4')),
    }];
    prisma.concertMedia.findMany = vi.fn(async () => rows);
    await mkdir(showDirTho980(), { recursive: true });
    await writeFile(join(showDirTho980(), 'VID_1.mp4'), videoBytesTho980('VID_1.mp4'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await uploadVideosTho980(['VID_1.mp4'], Buffer.from('not an image at all')).expect(201);

    expect(await postersOfTho980()).toEqual([]);
    expect(await incomingOfTho980()).toEqual([]);
  });
});

describe('a re-upload of a file whose original is gone (THO-1006)', () => {
  // A row can outlive its file (a deleted original, a restored database). The
  // duplicate check used to discard the bytes anyway, so the one way to
  // repair the archive, uploading the file again, threw the repair away.
  const sha = (buf) => createHash('sha256').update(buf).digest('hex');
  const showDirTho1006 = () => join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
  const videoBytesTho1006 = (name) => Buffer.from(`fake mp4 of ${name}`);
  const seedRowTho1006 = (overrides = {}) => {
    const rows = [{
      id: 1, filename: 'IMG_first.jpg', rel_path: 'user-1/2026-06-12 Oslo - Gojira/IMG_first.jpg',
      sha256: sha(jpeg()), ...overrides,
    }];
    prisma.concertMedia.findMany = vi.fn(async () => rows);
    return rows;
  };
  const uploadTho1006 = (...files) => {
    let req = request(app()).post('/data/concerts/attendances/1/media').set(...authHeader(admin));
    for (const [buf, name] of files) req = req.attach('files', buf, name);
    return req;
  };
  const incomingOfTho1006 = () => readdir(join(root, 'incoming')).catch(() => []);

  it('puts the bytes back at the row\'s path when its original is gone, without a new row', async () => {
    seedRowTho1006();

    const res = await uploadTho1006([jpeg(), 'IMG_again.jpg']).expect(201);

    expect(res.body.data.created).toEqual([]);
    expect(res.body.data.duplicates).toEqual([]);
    expect(res.body.data.repaired).toEqual(['IMG_again.jpg']);
    expect(prisma.concertMedia.create).not.toHaveBeenCalled();
    expect(await readFile(join(showDirTho1006(), 'IMG_first.jpg'))).toEqual(jpeg());
    expect(await readdir(showDirTho1006())).not.toContain('IMG_again.jpg');
    expect(await incomingOfTho1006()).toEqual([]);
  });

  it('recreates the show folder when it is gone too', async () => {
    seedRowTho1006();
    expect(await readdir(showDirTho1006()).catch(() => null)).toBeNull();

    await uploadTho1006([jpeg(), 'IMG_again.jpg']).expect(201);

    expect(await readdir(showDirTho1006())).toContain('IMG_first.jpg');
  });

  it('leaves a present original untouched and reports the upload as a duplicate', async () => {
    seedRowTho1006();
    await mkdir(showDirTho1006(), { recursive: true });
    await writeFile(join(showDirTho1006(), 'IMG_first.jpg'), 'the original');

    const res = await uploadTho1006([jpeg(), 'IMG_again.jpg']).expect(201);

    expect(res.body.data.duplicates).toEqual(['IMG_again.jpg']);
    expect(res.body.data.repaired).toEqual([]);
    expect(await readFile(join(showDirTho1006(), 'IMG_first.jpg'), 'utf8')).toBe('the original');
    expect(await incomingOfTho1006()).toEqual([]);
  });

  it('repairs once when the same lost bytes arrive twice in a batch, and calls the second a duplicate', async () => {
    seedRowTho1006();

    const res = await uploadTho1006([jpeg(), 'IMG_again.jpg'], [jpeg(), 'IMG_again_copy.jpg']).expect(201);

    expect(res.body.data.repaired).toEqual(['IMG_again.jpg']);
    expect(res.body.data.duplicates).toEqual(['IMG_again_copy.jpg']);
    expect(prisma.concertMedia.create).not.toHaveBeenCalled();
    expect(await incomingOfTho1006()).toEqual([]);
  });

  it('stores the poster sent with a repaired video', async () => {
    const bytes = videoBytesTho1006('VID_1.mp4');
    seedRowTho1006({
      filename: 'VID_1.mp4', rel_path: 'user-1/2026-06-12 Oslo - Gojira/VID_1.mp4', sha256: sha(bytes),
    });
    const poster = await (await import('sharp')).default(
      { create: { width: 64, height: 36, channels: 3, background: '#333' } }).webp().toBuffer();

    const res = await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .attach('files', bytes, { filename: 'VID_1.mp4', contentType: 'video/mp4' })
      .attach('posters', poster, { filename: 'VID_1.mp4.webp', contentType: 'image/webp' })
      .expect(201);

    expect(res.body.data.repaired).toEqual(['VID_1.mp4']);
    expect(await readFile(join(showDirTho1006(), 'VID_1.mp4'))).toEqual(bytes);
    expect(await readdir(join(showDirTho1006(), '.posters'))).toEqual(['VID_1.mp4.webp']);
    expect(await incomingOfTho1006()).toEqual([]);
  });

  it('writes nothing outside the archive for a row whose path escapes it, and calls the upload a duplicate', async () => {
    // Second row: the first row's path picks the show folder before the
    // duplicate check runs, and a path that escapes already fails there.
    const rows = seedRowTho1006({ sha256: 'some-other-file' });
    rows.push({ id: 2, filename: 'escape.jpg', rel_path: '../../escape.jpg', sha256: sha(jpeg()) });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await uploadTho1006([jpeg(), 'IMG_again.jpg']).expect(201);

    expect(res.body.data.duplicates).toEqual(['IMG_again.jpg']);
    expect(res.body.data.repaired).toEqual([]);
    expect(await readdir(root)).not.toContain('escape.jpg');
    expect(await readdir(dirname(root)).then((n) => n.includes('escape.jpg'))).toBe(false);
    expect(await incomingOfTho1006()).toEqual([]);
  });

  it('treats a row with an empty path as a duplicate', async () => {
    seedRowTho1006({ rel_path: '' });

    const res = await uploadTho1006([jpeg(), 'IMG_again.jpg']).expect(201);

    expect(res.body.data.duplicates).toEqual(['IMG_again.jpg']);
    expect(res.body.data.repaired).toEqual([]);
    expect(await incomingOfTho1006()).toEqual([]);
  });
});

describe('which folder a show lands in', () => {
  // A stateful stand-in for the table, because both of these are about what a
  // second upload does with what the first one left behind. The fake object
  // itself is the one installed at module scope — only its methods are
  // replaced, for the reason at the top of this file.
  let rows;
  const stateful = () => {
    rows = [];
    prisma.concertMedia.findMany = vi.fn(async ({ where }) =>
      rows.filter((r) => r.attendance_id === where.attendance_id));
    prisma.concertMedia.create = vi.fn(async ({ data }) => {
      const row = { id: rows.length + 1, ...data };
      rows.push(row);
      return row;
    });
  };

  const post = (attendanceId, filename) => request(app())
    .post(`/data/concerts/attendances/${attendanceId}/media`)
    .set(...authHeader(admin))
    .attach('files', jpeg(), filename);

  it('keeps one night in one folder when a support act is added between two uploads', async () => {
    // headlinerOf reads concert.bands[0] from a relation fetched with no
    // orderBy, so adding a band to the bill changed what the same show derived
    // to and filed its next upload in '2026-06-12 Oslo - Alcest' beside the
    // half-full '2026-06-12 Oslo - Gojira'. The directory is settled by the
    // first upload now and never recomputed.
    stateful();
    await post(1, 'A.jpg').expect(201);

    prisma.concertAttendance.findUnique = vi.fn(async () => ({
      ...attendanceRow,
      concert_rel: {
        ...attendanceRow.concert_rel,
        bands: [
          { band: 7, band_rel: { id: 7, name: 'Alcest' } },
          ...attendanceRow.concert_rel.bands,
        ],
      },
    }));
    await post(1, 'B.jpg').expect(201);

    expect(await readdir(join(root, 'archive', 'user-1')))
      .toEqual(['2026-06-12 Oslo - Gojira']);
  });

  it('gives two shows that derive the same name a folder each, and a rebuild files them apart', async () => {
    // Venue is deliberately not in the folder name, so a duplicate Concert row
    // for one night — or an early and a late show — derived one folder for two
    // attended concerts. The sidecar holds a single scalar concert_id, so the
    // second show's files were filed under the first at write time and a
    // rebuild reattributed them with every drift channel empty.
    stateful();
    const second = {
      ...attendanceRow,
      id: 2,
      concert_id: 9000,
      concert_rel: { ...attendanceRow.concert_rel, id: 9000, venue: 'Rockefeller' },
    };
    prisma.concertAttendance.findUnique = vi.fn(async ({ where }) =>
      (where.id === 2 ? second : attendanceRow));

    await post(1, 'A.jpg').expect(201);
    await post(2, 'B.jpg').expect(201);

    expect(await readdir(join(root, 'archive', 'user-1'))).toEqual([
      '2026-06-12 Oslo - Gojira', '2026-06-12 Oslo - Gojira (2)',
    ]);

    const { collectArchive, planRebuild, attendanceKey } = await import('../../utils/mediaRebuild.js');
    const { sidecars, filesOnDisk } = await collectArchive(join(root, 'archive'));
    const plan = planRebuild({
      sidecars,
      filesOnDisk,
      attendanceIds: new Map([
        [attendanceKey('user-1', 8417), 1],
        [attendanceKey('user-1', 9000), 2],
      ]),
    });

    expect(plan.upserts.map((u) => [u.attendance_id, u.filename]).sort())
      .toEqual([[1, 'A.jpg'], [2, 'B.jpg']]);
  });

  it('gives those two shows a folder each when their first uploads arrive at once', async () => {
    // The show lock is per attendance, and these are two attendances, so it
    // let both requests through together. Each read the empty folder's
    // missing sidecar as free, both took it, and both chose IMG_1.jpg from
    // the same empty listing: the second rename replaced the first's bytes,
    // and its sidecar entry landed in a sidecar owned by the first concert.
    stateful();
    const create = prisma.concertMedia.create;
    // Widened like a real insert, so neither request writes its sidecar
    // before the other has chosen a folder.
    prisma.concertMedia.create = vi.fn(async (args) => {
      await sleep(15);
      return create(args);
    });
    const second = {
      ...attendanceRow,
      id: 2,
      concert_id: 9000,
      concert_rel: { ...attendanceRow.concert_rel, id: 9000, venue: 'Rockefeller' },
    };
    prisma.concertAttendance.findUnique = vi.fn(async ({ where }) =>
      (where.id === 2 ? second : attendanceRow));

    const send = (attendanceId, seed) => request(app())
      .post(`/data/concerts/attendances/${attendanceId}/media`)
      .set(...authHeader(admin))
      .attach('files', jpeg(seed), 'IMG_1.jpg');
    const [a, b] = await Promise.all([send(1, 'first'), send(2, 'second')]);
    expect([a.status, b.status]).toEqual([201, 201]);

    const userDir = join(root, 'archive', 'user-1');
    const folders = (await readdir(userDir)).sort();
    expect(folders).toEqual(['2026-06-12 Oslo - Gojira', '2026-06-12 Oslo - Gojira (2)']);

    // Each folder belongs to one concert and holds that concert's bytes.
    const owners = {};
    for (const folder of folders) {
      const sidecar = JSON.parse(await readFile(join(userDir, folder, 'concert-media.json'), 'utf8'));
      const bytes = await readFile(join(userDir, folder, 'IMG_1.jpg'));
      owners[sidecar.concert_id] = bytes.subarray(baseJpeg.length).toString();
    }
    expect(owners).toEqual({ 8417: 'first', 9000: 'second' });
  });
});

describe('GET /bands/:bandId/media', () => {
  it('rejects an unauthenticated read', async () => {
    await request(app()).get('/data/concerts/bands/92/media').expect(401);
  });

  it('returns the stats, the rail and the files for the caller only', async () => {
    prisma.concertAttendance.findMany = vi.fn(async ({ where, select }) => {
      // The route must scope by the caller's own wishlist. A band's shows are
      // not global information: Band rows are shared across every account.
      expect(where.wishlist_rel.user_id).toBe('user-1');
      // Asserted on the query itself, not just the fixture below: this fake
      // client returns whatever a test hands it regardless of `select`, so
      // checking only the response would keep passing even if the real
      // query stopped asking for `bands` — the rail needs it for the tagging
      // picker's choices, and only the query shape can prove it is asked for.
      expect(select.concert_rel.select.bands).toBeTruthy();
      return [{ id: 1, concert_rel: {
        id: 8417, concert_date: new Date('2026-06-12T19:00:00Z'), venue: 'Sentrum Scene', city: 'Oslo',
        bands: [{ band_rel: { id: 92, name: 'Gojira' } }],
      } }];
    });
    prisma.concertMedia.findMany = vi.fn(async () => [
      { id: 5, attendance_id: 1, band_id: 92, filename: 'IMG_1.jpg', kind: 'PHOTO',
        caption: '', width: 4080, height: 3072, duration_ms: null, taken_at: null, sha256: 'h5' },
    ]);

    const res = await request(app())
      .get('/data/concerts/bands/92/media')
      .set(...authHeader({ id: 'user-1' }))
      .expect(200);

    expect(res.body.data.stats).toMatchObject({ files: 1, shows_attended: 1, shows_with_media: 1 });
    // The bill travels on the rail row too: it is what a tagging picker in
    // the band view would offer, and deleting the query's `bands` select
    // should fail this, not just look wrong in a screenshot.
    expect(res.body.data.rail[0]).toMatchObject({ attendance_id: 1, count: 1, bands: [{ id: 92, name: 'Gojira' }] });
    expect(res.body.data.files[0].thumb).toMatch(/^https:\/\/api\.example\.com\/data\/concerts\/media\/5\/thumb\?t=/);
  });

  it('does not let an unconfirmed show date corrupt the year stats', async () => {
    // dateOnly(null) does not throw — it slices a Unix-epoch string and
    // returns '1970-01-01' — so a TBD concert_date would otherwise drag
    // first_year to 1970 and inflate per_year into a decades-long gap-filled
    // series. Probed directly against the unfiltered route: this exact
    // fixture produced first_year: 1970 and a 57-entry per_year.
    prisma.concertAttendance.findMany = vi.fn(async () => [
      { id: 1, concert_rel: { id: 8417, concert_date: null, venue: 'TBD', city: 'Oslo', bands: [] } },
      { id: 2, concert_rel: {
        id: 8418, concert_date: new Date('2026-06-12T19:00:00Z'), venue: 'Sentrum Scene', city: 'Oslo',
        bands: [{ band_rel: { id: 92, name: 'Gojira' } }],
      } },
    ]);
    // A photo tied to the dateless attendance too, so the fix is proven by
    // the whole show dropping out cleanly rather than by there being nothing
    // to drop.
    prisma.concertMedia.findMany = vi.fn(async () => [
      { id: 9, attendance_id: 1, band_id: 92, filename: 'ghost.jpg', kind: 'PHOTO', sha256: 'h9' },
      { id: 5, attendance_id: 2, band_id: 92, filename: 'IMG_1.jpg', kind: 'PHOTO', sha256: 'h5' },
    ]);

    const res = await request(app())
      .get('/data/concerts/bands/92/media')
      .set(...authHeader({ id: 'user-1' }))
      .expect(200);

    expect(res.body.data.stats).toMatchObject({ first_year: 2026, last_year: 2026 });
    expect(res.body.data.rail).toHaveLength(1);
    expect(res.body.data.files).toHaveLength(1);
  });

  it('returns an empty overview for a band with no attended shows', async () => {
    prisma.concertAttendance.findMany = vi.fn(async () => []);
    prisma.concertMedia.findMany = vi.fn(async () => []);
    const res = await request(app())
      .get('/data/concerts/bands/92/media')
      .set(...authHeader({ id: 'user-1' }))
      .expect(200);
    expect(res.body.data).toMatchObject({ rail: [], files: [] });
    expect(res.body.data.stats.files).toBe(0);
  });

  it('says until when each file is shared, from one query for the whole band', async () => {
    const until = new Date(Date.now() + 5 * 3600e3);
    prisma.concertAttendance.findMany = vi.fn(async () => [{ id: 1, concert_rel: {
      id: 8417, concert_date: new Date('2026-06-12T19:00:00Z'), venue: 'Sentrum Scene', city: 'Oslo',
      bands: [{ band_rel: { id: 92, name: 'Gojira' } }],
    } }]);
    prisma.concertMedia.findMany = vi.fn(async () => [
      { id: 5, attendance_id: 1, band_id: 92, filename: 'IMG_1.jpg', kind: 'PHOTO', sha256: 'h5' },
      { id: 6, attendance_id: 1, band_id: 92, filename: 'IMG_2.jpg', kind: 'PHOTO', sha256: 'h6' },
    ]);
    prisma.mediaShareLink.findMany = vi.fn(async () => [{ media_id: 6, expires_at: until }]);

    const res = await request(app())
      .get('/data/concerts/bands/92/media')
      .set(...authHeader({ id: 'user-1' }))
      .expect(200);

    const byId = Object.fromEntries(res.body.data.files.map((f) => [f.id, f.shared_until]));
    expect(byId).toEqual({ 5: null, 6: until.toISOString() });
    expect(prisma.mediaShareLink.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.mediaShareLink.findMany.mock.calls[0][0].where.media_id).toEqual({ in: [5, 6] });
  });
});

describe('GET /attendances/:id/media', () => {
  it('reports how many of the show\'s files still have no band', async () => {
    // This count is the gig view's progress bar: it ticks down as a sweep tags
    // files, and an empty pile is the done state.
    prisma.concertMedia.findMany = vi.fn(async () => [
      { id: 1, attendance_id: 1, band_id: null, filename: 'a.jpg', kind: 'PHOTO', sha256: 'h1' },
      { id: 2, attendance_id: 1, band_id: 92, filename: 'b.jpg', kind: 'PHOTO', sha256: 'h2' },
      { id: 3, attendance_id: 1, band_id: null, filename: 'c.jpg', kind: 'PHOTO', sha256: 'h3' },
    ]);
    const res = await request(app())
      .get('/data/concerts/attendances/1/media')
      .set(...authHeader({ id: 'user-1' }))
      .expect(200);

    expect(res.body.data.untagged).toBe(2);
    expect(res.body.data.files).toHaveLength(3);
  });

  it('asks for the night in the order it happened, not the order it was uploaded', async () => {
    // Ordered in Postgres rather than on the client because everything
    // downstream inherits it: the grid, the shift-click range, and the clips the
    // lightbox reasons about to guess which song a video is of.
    //
    // Nulls last, and there will be some — a photograph whose EXIF carried no
    // stamp, a clip whose container had none, and everything uploaded before
    // either was read. An unknown time is not the same as a late one, so they
    // keep upload order among themselves and sit after everything placeable.
    prisma.concertMedia.findMany = vi.fn(async () => []);
    await request(app())
      .get('/data/concerts/attendances/1/media')
      .set(...authHeader({ id: 'user-1' }))
      .expect(200);

    expect(prisma.concertMedia.findMany.mock.calls[0][0].orderBy).toEqual([
      { taken_at: { sort: 'asc', nulls: 'last' } },
      { id: 'asc' },
    ]);
  });

  it('sends the night\'s bill and both setlists, so the song picker needs no second request', async () => {
    prisma.concertMedia.findMany = vi.fn(async () => []);
    const res = await request(app())
      .get('/data/concerts/attendances/1/media')
      .set(...authHeader({ id: 'user-1' }))
      .expect(200);

    expect(res.body.data.bands).toEqual([{
      id: 92,
      name: 'Gojira',
      setlist: { songs: [{ name: 'Stranded', tape: false, cover: null }] },
      recent_setlist: { songs: [{ name: 'Flying Whales', tape: false, cover: null }] },
      // `linked` is how the client tells an act it can tag straight away from
      // one that needs a Band row created first.
      linked: true,
      missed: false,
    }]);
  });

  it('says which acts on the bill you did not see, so the rail can show it', async () => {
    prisma.attendanceMissedBand.findMany = vi.fn(async () => [{ band_id: 92 }]);
    const res = await request(app())
      .get('/data/concerts/attendances/1/media')
      .set(...authHeader({ id: 'user-1' }))
      .expect(200);

    expect(prisma.attendanceMissedBand.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { attendance_id: 1 },
    }));
    expect(res.body.data.bands[0]).toMatchObject({ id: 92, missed: true });
  });

  it('sends the support acts too, so the bill is the whole bill', async () => {
    // On a festival most of the lineup has no Band row at all — support acts
    // nobody has wishlisted live only in the scraped metadata. The gig view is
    // the only place that says who played a night you went to.
    prisma.concertMedia.findMany = vi.fn(async () => []);
    prisma.concertAttendance.findUnique = vi.fn(async () => ({
      ...attendanceRow,
      concert_rel: {
        ...attendanceRow.concert_rel,
        metadata: JSON.stringify(['Gojira', 'Svalbard']),
      },
    }));

    const res = await request(app())
      .get('/data/concerts/attendances/1/media')
      .set(...authHeader({ id: 'user-1' }))
      .expect(200);

    expect(res.body.data.bands.map((b) => b.name)).toEqual(['Gojira', 'Svalbard']);
    expect(res.body.data.bands[1]).toMatchObject({ id: null, linked: false });
  });

  it('refuses a show that is not the caller\'s', async () => {
    // Not found, with the body a missing one gets: a 403 told the caller the
    // id exists and is somebody else's.
    const res = await request(app())
      .get('/data/concerts/attendances/1/media')
      .set(...authHeader({ id: 'someone-else' }))
      .expect(404);
    expect(res.body).toEqual({ success: false, error: 'Attendance not found' });
  });

  it('names the show, so the upload dialog can say which stage a file goes to', async () => {
    const res = await request(app())
      .get('/data/concerts/attendances/1/media')
      .set(...authHeader({ id: 'user-1' }))
      .expect(200);

    expect(res.body.data.concert).toEqual({
      id: 8417, date: '2026-06-12', venue: 'Sentrum Scene', city: 'Oslo',
    });
  });

  it('gives a show with no confirmed date no date, rather than 1970', async () => {
    prisma.concertAttendance.findUnique = vi.fn(async () => ({
      ...attendanceRow,
      concert_rel: { ...attendanceRow.concert_rel, concert_date: null },
    }));

    const res = await request(app())
      .get('/data/concerts/attendances/1/media')
      .set(...authHeader({ id: 'user-1' }))
      .expect(200);

    expect(res.body.data.concert.date).toBeNull();
  });

  it('says until when the night is shared as an album, asking only for the caller\'s live links (THO-892)', async () => {
    const until = new Date(Date.now() + 6 * 24 * 3600e3);
    const unshared = await request(app())
      .get('/data/concerts/attendances/1/media').set(...authHeader({ id: 'user-1' })).expect(200);
    expect(unshared.body.data.album_shared_until).toBeNull();

    prisma.mediaAlbumShareLink.findFirst = vi.fn(async () => ({ expires_at: until }));
    const shared = await request(app())
      .get('/data/concerts/attendances/1/media').set(...authHeader({ id: 'user-1' })).expect(200);
    expect(shared.body.data.album_shared_until).toBe(until.toISOString());
    // Scoped to the caller, to links that still work, and to this show.
    expect(prisma.mediaAlbumShareLink.findFirst.mock.calls[0][0].where).toMatchObject({
      user_id: 'user-1', revoked_at: null, expires_at: { gt: expect.any(Date) }, attendance_ids: { has: 1 },
    });
  });

  it('says until when the night\'s picks are shared, apart from the whole night (THO-849)', async () => {
    const picksUntilTho849 = new Date(Date.now() + 2 * 24 * 3600e3);
    prisma.mediaAlbumShareLink.findFirst = vi.fn(async ({ where }) => (where.picks_only ? { expires_at: picksUntilTho849 } : null));
    const res = await request(app())
      .get('/data/concerts/attendances/1/media').set(...authHeader({ id: 'user-1' })).expect(200);
    expect(res.body.data.album_shared_until).toBeNull();
    expect(res.body.data.album_picks_shared_until).toBe(picksUntilTho849.toISOString());
    // Each asked for its own kind, so a picks link never reads as the whole
    // night being out, nor the other way round.
    expect(prisma.mediaAlbumShareLink.findFirst.mock.calls.map(([q]) => q.where.picks_only).sort()).toEqual([false, true]);
  });

  it('says until when each file is shared: its latest live link, or null', async () => {
    // The route hands back one live link per file, but nothing in the table
    // stops two, so the answer is the last of them to run out.
    const soon = new Date(Date.now() + 3600e3);
    const later = new Date(Date.now() + 11 * 3600e3);
    prisma.concertMedia.findMany = vi.fn(async () => [
      { id: 1, attendance_id: 1, band_id: null, filename: 'a.jpg', kind: 'PHOTO', sha256: 'h1' },
      { id: 2, attendance_id: 1, band_id: null, filename: 'b.jpg', kind: 'PHOTO', sha256: 'h2' },
    ]);
    prisma.mediaShareLink.findMany = vi.fn(async () => [
      { media_id: 1, expires_at: soon },
      { media_id: 1, expires_at: later },
    ]);

    const res = await request(app())
      .get('/data/concerts/attendances/1/media')
      .set(...authHeader({ id: 'user-1' }))
      .expect(200);

    expect(res.body.data.files.map((f) => f.shared_until)).toEqual([later.toISOString(), null]);
  });

  it('asks about every file\'s links in one query, and only about live ones', async () => {
    prisma.concertMedia.findMany = vi.fn(async () => [
      { id: 1, attendance_id: 1, band_id: null, filename: 'a.jpg', kind: 'PHOTO', sha256: 'h1' },
      { id: 2, attendance_id: 1, band_id: null, filename: 'b.jpg', kind: 'PHOTO', sha256: 'h2' },
      { id: 3, attendance_id: 1, band_id: null, filename: 'c.jpg', kind: 'PHOTO', sha256: 'h3' },
    ]);
    const before = new Date();

    await request(app())
      .get('/data/concerts/attendances/1/media')
      .set(...authHeader({ id: 'user-1' }))
      .expect(200);

    expect(prisma.mediaShareLink.findMany).toHaveBeenCalledTimes(1);
    const { where } = prisma.mediaShareLink.findMany.mock.calls[0][0];
    expect(where).toMatchObject({ media_id: { in: [1, 2, 3] }, revoked_at: null });
    expect(where.expires_at.gt.getTime()).toBeGreaterThanOrEqual(before.getTime());
  });

  it('counts only links to the whole file, not to a moment of a video', async () => {
    // The lightbox answers shared_until by asking for the file's link again,
    // with no range. A moment counted here would make that ask mint a
    // whole-file link nobody meant to share.
    prisma.concertMedia.findMany = vi.fn(async () => [
      { id: 1, attendance_id: 1, band_id: null, filename: 'VID_1.mp4', kind: 'VIDEO', sha256: 'h1' },
    ]);

    await request(app())
      .get('/data/concerts/attendances/1/media')
      .set(...authHeader({ id: 'user-1' }))
      .expect(200);

    const { where } = prisma.mediaShareLink.findMany.mock.calls[0][0];
    // Exactly null, which is how normaliseRange stores the whole file; a
    // missing key would match every link.
    expect(where.start_ms).toBeNull();
    expect(where.end_ms).toBeNull();
  });

  it('does not ask about links for a show with no files', async () => {
    await request(app())
      .get('/data/concerts/attendances/1/media')
      .set(...authHeader({ id: 'user-1' }))
      .expect(200);

    expect(prisma.mediaShareLink.findMany).not.toHaveBeenCalled();
  });
});

describe('GET /attendances/media (THO-917)', () => {
  // The caller's attendances 1 and 2, as the ownership query would answer
  // them: it is asked with the caller in its `where`, so it only ever returns
  // ids the caller owns. Anything else it was asked about is simply absent.
  const ownedOnlyTho917 = (ownedIds) => vi.fn(async ({ where }) => (
    where.id.in.filter((id) => ownedIds.includes(id)).map((id) => ({ id }))
  ));
  const photoTho917 = (id, attendanceId, extra = {}) => ({
    id, attendance_id: attendanceId, band_id: null, filename: `${id}.jpg`, kind: 'PHOTO', sha256: `h${id}`, ...extra,
  });

  it('answers every owned night\'s files in one response, grouped by attendance', async () => {
    prisma.concertAttendance.findMany = ownedOnlyTho917([1, 2, 3]);
    prisma.concertMedia.findMany = vi.fn(async () => [
      photoTho917(10, 1), photoTho917(11, 2), photoTho917(12, 1),
    ]);

    const res = await request(app())
      .get('/data/concerts/attendances/media?ids=1,2,3')
      .set(...authHeader({ id: 'user-1' }))
      .expect(200);

    expect(prisma.concertMedia.findMany).toHaveBeenCalledTimes(1);
    expect(Object.keys(res.body.data.attendances).sort()).toEqual(['1', '2', '3']);
    expect(res.body.data.attendances['1'].files.map((f) => f.id)).toEqual([10, 12]);
    expect(res.body.data.attendances['2'].files.map((f) => f.id)).toEqual([11]);
    // An owned night with nothing uploaded is present and empty, not missing:
    // the recap would otherwise count a quiet night as one it failed to load.
    expect(res.body.data.attendances['3']).toEqual({ files: [] });
    expect(res.body.data.missing).toEqual([]);
    // Each file carries what the per-night listing gives it.
    expect(res.body.data.attendances['1'].files[0]).toMatchObject({ shared_until: null, kind: 'PHOTO' });
  });

  it('reports somebody else\'s attendance and an unknown one alike as missing, and never reads their media', async () => {
    // 7 is somebody else's and 999 does not exist. The ownership query cannot
    // tell them apart, by design, so neither can the answer.
    prisma.concertAttendance.findMany = ownedOnlyTho917([1]);
    prisma.concertMedia.findMany = vi.fn(async () => [photoTho917(10, 1)]);

    const res = await request(app())
      .get('/data/concerts/attendances/media?ids=999,1,7')
      .set(...authHeader({ id: 'user-1', role: 'ADMIN' }))
      .expect(200);

    // Ownership is the caller's wishlist, admin or not, as in ownAttendance.
    expect(prisma.concertAttendance.findMany.mock.calls[0][0].where).toEqual({
      id: { in: [1, 7, 999] }, wishlist_rel: { user_id: 'user-1' },
    });
    expect(prisma.concertMedia.findMany.mock.calls[0][0].where).toEqual({ attendance_id: { in: [1] } });
    expect(res.body.data.missing).toEqual([7, 999]);
    expect(Object.keys(res.body.data.attendances)).toEqual(['1']);
  });

  it('does not read any media when none of the attendances is the caller\'s', async () => {
    prisma.concertAttendance.findMany = ownedOnlyTho917([]);

    const res = await request(app())
      .get('/data/concerts/attendances/media?ids=7')
      .set(...authHeader({ id: 'user-1' }))
      .expect(200);

    expect(prisma.concertMedia.findMany).not.toHaveBeenCalled();
    expect(prisma.mediaShareLink.findMany).not.toHaveBeenCalled();
    expect(res.body.data).toEqual({ attendances: {}, missing: [7] });
  });

  it('refuses a list over the cap or not of ids without reaching the database', async () => {
    const user = authHeader({ id: 'user-1' });
    const overCapTho917 = Array.from({ length: 201 }, (_, i) => i + 1).join(',');
    for (const query of [`?ids=${overCapTho917}`, '?ids=abc', '?ids=1,abc', '?ids=', '']) {
      await request(app()).get(`/data/concerts/attendances/media${query}`).set(...user).expect(400);
    }
    expect(prisma.concertAttendance.findMany).not.toHaveBeenCalled();
    expect(prisma.concertMedia.findMany).not.toHaveBeenCalled();
  });

  it('collapses an id named twice before counting it against the cap', async () => {
    prisma.concertAttendance.findMany = ownedOnlyTho917([1]);
    const twoHundredAndOneTho917 = [...Array.from({ length: 200 }, (_, i) => i + 1), 1].join(',');

    await request(app())
      .get(`/data/concerts/attendances/media?ids=${twoHundredAndOneTho917}`)
      .set(...authHeader({ id: 'user-1' }))
      .expect(200);

    expect(prisma.concertAttendance.findMany.mock.calls[0][0].where.id.in).toHaveLength(200);
  });

  it('rejects an unauthenticated request', async () => {
    await request(app()).get('/data/concerts/attendances/media?ids=1').expect(401);
    expect(prisma.concertAttendance.findMany).not.toHaveBeenCalled();
  });

  it('signs each file\'s URLs for the caller', async () => {
    prisma.concertAttendance.findMany = ownedOnlyTho917([1]);
    prisma.concertMedia.findMany = vi.fn(async () => [photoTho917(10, 1)]);

    const res = await request(app())
      .get('/data/concerts/attendances/media?ids=1')
      .set(...authHeader({ id: 'user-1' }))
      .expect(200);

    const { thumb } = res.body.data.attendances['1'].files[0];
    expect(thumb).toMatch(/^https:\/\/api\.example\.com\/data\/concerts\/media\/10\/thumb\?t=/);
    const token = new URL(thumb).searchParams.get('t');
    expect(verifyMediaTokenTho917(token, { mediaId: 10, copy: 'thumb' })).toEqual({ ok: true, userId: 'user-1' });
  });

  it('orders files by taken-at, nulls last, and keeps that order within each night', async () => {
    prisma.concertAttendance.findMany = ownedOnlyTho917([1, 2]);
    // As Postgres would hand them back under the orderBy asserted below.
    prisma.concertMedia.findMany = vi.fn(async () => [
      photoTho917(20, 2, { taken_at: '2026-06-12T19:00:00.000Z' }),
      photoTho917(11, 1, { taken_at: '2026-06-12T20:00:00.000Z' }),
      photoTho917(10, 1, { taken_at: null }),
      photoTho917(12, 1, { taken_at: null }),
    ]);

    const res = await request(app())
      .get('/data/concerts/attendances/media?ids=1,2')
      .set(...authHeader({ id: 'user-1' }))
      .expect(200);

    expect(prisma.concertMedia.findMany.mock.calls[0][0].orderBy).toEqual([
      { taken_at: { sort: 'asc', nulls: 'last' } },
      { id: 'asc' },
    ]);
    expect(res.body.data.attendances['1'].files.map((f) => f.id)).toEqual([11, 10, 12]);
  });
});

describe('PATCH /media', () => {
  it('sets the band on several files at once', async () => {
    // The grid multi-selects, so this takes a list. One request per tile would
    // be forty requests to fix a festival import.
    const dir = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
    await mkdir(dir, { recursive: true });

    prisma.concertMedia.findMany = vi.fn(async () => [
      { id: 5, attendance_id: 1, rel_path: 'user-1/2026-06-12 Oslo - Gojira/IMG_1.jpg', filename: 'IMG_1.jpg',
        kind: 'PHOTO', sha256: 'h5', bytes: 1234, width: 4080, height: 3072, duration_ms: null,
        caption: null, taken_at: null, band_id: null,
        attendance_rel: {
          wishlist_rel: { user_id: 'user-1' },
          concert_rel: {
            id: 8417, concert_date: new Date('2026-06-12T19:00:00Z'), venue: 'Sentrum Scene', city: 'Oslo', country: 'NO',
            bands: [{ band_rel: { id: 92, name: 'Gojira' } }],
          },
        } },
    ]);
    prisma.concertMedia.update = vi.fn(async ({ data }) => ({ id: 5, ...data }));
    prisma.$transaction = vi.fn(async (fns) => Promise.all(fns.map((f) => (typeof f === 'function' ? f() : f))));

    await request(app())
      .patch('/data/concerts/media')
      .set(...authHeader({ id: 'user-1' }))
      .send({ ids: [5], band_id: 92, caption: 'stage dive' })
      .expect(200);

    expect(prisma.concertMedia.update).toHaveBeenCalled();
    const sidecar = JSON.parse(await readFile(join(dir, 'concert-media.json'), 'utf8'));
    expect(sidecar.files[0]).toMatchObject({ band_id: 92, band_name: 'Gojira', caption: 'stage dive' });
  });

  it('answers 409, not 500, when the sidecar of the show holds a null entry (THO-1124)', async () => {
    const dir = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'concert-media.json'), JSON.stringify({ version: 1, files: [null] }));
    prisma.concertMedia.findMany = vi.fn(async () => [
      { id: 5, attendance_id: 1, rel_path: 'user-1/2026-06-12 Oslo - Gojira/IMG_1.jpg', filename: 'IMG_1.jpg',
        kind: 'PHOTO', sha256: 'h5', bytes: 1234, width: null, height: null, duration_ms: null,
        caption: null, taken_at: null, band_id: null,
        attendance_rel: {
          wishlist_rel: { user_id: 'user-1' },
          concert_rel: {
            id: 8417, concert_date: new Date('2026-06-12T19:00:00Z'), venue: 'Sentrum Scene', city: 'Oslo', country: 'NO',
            bands: [{ band_rel: { id: 92, name: 'Gojira' } }],
          },
        } },
    ]);
    prisma.concertMedia.update = vi.fn(async ({ data }) => ({ id: 5, ...data }));
    prisma.$transaction = vi.fn(async (fns) => Promise.all(fns.map((f) => (typeof f === 'function' ? f() : f))));

    const res = await request(app())
      .patch('/data/concerts/media')
      .set(...authHeader({ id: 'user-1' }))
      .send({ ids: [5], band_id: 92 })
      .expect(409);

    expect(res.body.error).toMatch(/malformed/);
  });

  it('refuses to touch a file that is not the caller\'s', async () => {
    prisma.concertMedia.findMany = vi.fn(async () => [
      { id: 5, attendance_id: 1, rel_path: 'x/y/z.jpg', filename: 'z.jpg',
        attendance_rel: { wishlist_rel: { user_id: 'someone-else' }, concert_rel: { bands: [] } } },
    ]);
    const res = await request(app())
      .patch('/data/concerts/media')
      .set(...authHeader({ id: 'user-1' }))
      .send({ ids: [5], caption: 'nope' })
      .expect(404);
    // The body a missing id gets, so the two cannot be told apart.
    expect(res.body).toEqual({ success: false, error: 'Some media not found' });
  });

  it('refuses everything when only the second of two rows belongs to someone else', async () => {
    // A `rows.some(...)` check over the whole list looks the same as a
    // first-row-only check when every test sends one row. This sends two, with
    // the offending row second, so a check that only inspects rows[0] would
    // wrongly let this through and start updating the caller's own file.
    prisma.concertMedia.findMany = vi.fn(async () => [
      { id: 5, attendance_id: 1, rel_path: 'user-1/showA/IMG_1.jpg', filename: 'IMG_1.jpg',
        attendance_rel: { wishlist_rel: { user_id: 'user-1' }, concert_rel: { bands: [{ band_rel: { id: 92, name: 'Gojira' } }] } } },
      { id: 6, attendance_id: 2, rel_path: 'someone-else/showB/IMG_2.jpg', filename: 'IMG_2.jpg',
        attendance_rel: { wishlist_rel: { user_id: 'someone-else' }, concert_rel: { bands: [] } } },
    ]);
    prisma.concertMedia.update = vi.fn(async ({ data }) => ({ id: 5, ...data }));

    await request(app())
      .patch('/data/concerts/media')
      .set(...authHeader({ id: 'user-1' }))
      .send({ ids: [5, 6], caption: 'nope' })
      .expect(404);

    expect(prisma.concertMedia.update).not.toHaveBeenCalled();
  });

  it('refuses a band that is only on the first of two selected shows\' bills, and updates neither', async () => {
    // Same shape of gap as the ownership check above: a `rows.every(...)`
    // that only ever sees one row in the tests would let a bill mismatch on
    // the second show through silently.
    prisma.concertMedia.findMany = vi.fn(async () => [
      { id: 5, attendance_id: 1, rel_path: 'user-1/showA/IMG_1.jpg', filename: 'IMG_1.jpg',
        attendance_rel: { wishlist_rel: { user_id: 'user-1' }, concert_rel: { bands: [{ band_rel: { id: 92, name: 'Gojira' } }] } } },
      { id: 6, attendance_id: 2, rel_path: 'user-1/showB/IMG_2.jpg', filename: 'IMG_2.jpg',
        attendance_rel: { wishlist_rel: { user_id: 'user-1' }, concert_rel: { bands: [{ band_rel: { id: 7, name: 'Mastodon' } }] } } },
    ]);
    prisma.concertMedia.update = vi.fn(async ({ data }) => ({ id: 5, ...data }));

    await request(app())
      .patch('/data/concerts/media')
      .set(...authHeader({ id: 'user-1' }))
      .send({ ids: [5, 6], band_id: 92 })
      .expect(400);

    expect(prisma.concertMedia.update).not.toHaveBeenCalled();
  });

  it('treats a repeated id as one file, not a missing one', async () => {
    // {ids:[5,5]} asks for the same file twice. Comparing the raw request
    // array's length against the rows Postgres returned for the deduplicated
    // id set would read the repeat as "one id came back missing" and 404 a
    // file that exists and belongs to the caller.
    const dir = join(root, 'archive', 'user-1', 'showA');
    await mkdir(dir, { recursive: true });

    prisma.concertMedia.findMany = vi.fn(async () => [
      { id: 5, attendance_id: 1, rel_path: 'user-1/showA/IMG_1.jpg', filename: 'IMG_1.jpg',
        kind: 'PHOTO', sha256: 'h5', bytes: 1234, width: 4080, height: 3072, duration_ms: null,
        caption: null, taken_at: null, band_id: null,
        attendance_rel: {
          wishlist_rel: { user_id: 'user-1' },
          concert_rel: {
            id: 8417, concert_date: new Date('2026-06-12T19:00:00Z'), venue: 'Sentrum Scene', city: 'Oslo', country: 'NO',
            bands: [{ band_rel: { id: 92, name: 'Gojira' } }],
          },
        } },
    ]);
    prisma.concertMedia.update = vi.fn(async ({ data }) => ({ id: 5, ...data }));
    prisma.$transaction = vi.fn(async (fns) => Promise.all(fns.map((f) => (typeof f === 'function' ? f() : f))));

    const res = await request(app())
      .patch('/data/concerts/media')
      .set(...authHeader({ id: 'user-1' }))
      .send({ ids: [5, 5], caption: 'twice' })
      .expect(200);

    expect(res.body.data.updated).toBe(1);
    expect(prisma.concertMedia.update).toHaveBeenCalledTimes(1);
  });

  it('creates the sidecar when a retag lands on a show that never got one', async () => {
    // Postgres is explicitly a disposable index rebuilt from sidecars, so a
    // tag that reaches only the database is a tag that vanishes the next time
    // anything rebuilds. Probed directly against the pre-fix route: this
    // fixture returned 200 with no concert-media.json ever written.
    const dir = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
    await mkdir(dir, { recursive: true });

    prisma.concertMedia.findMany = vi.fn(async () => [
      { id: 5, attendance_id: 1, rel_path: 'user-1/2026-06-12 Oslo - Gojira/IMG_1.jpg', filename: 'IMG_1.jpg',
        kind: 'PHOTO', sha256: 'h5', bytes: 1234, width: 4080, height: 3072, duration_ms: null,
        caption: null, taken_at: null, band_id: null,
        attendance_rel: {
          wishlist_rel: { user_id: 'user-1' },
          concert_rel: {
            id: 8417, concert_date: new Date('2026-06-12T19:00:00Z'), venue: 'Sentrum Scene', city: 'Oslo', country: 'NO',
            bands: [{ band_rel: { id: 92, name: 'Gojira' } }],
          },
        } },
    ]);
    prisma.concertMedia.update = vi.fn(async ({ data }) => ({ id: 5, ...data }));
    prisma.$transaction = vi.fn(async (fns) => Promise.all(fns.map((f) => (typeof f === 'function' ? f() : f))));

    await request(app())
      .patch('/data/concerts/media')
      .set(...authHeader({ id: 'user-1' }))
      .send({ ids: [5], band_id: 92 })
      .expect(200);

    const sidecar = JSON.parse(await readFile(join(dir, 'concert-media.json'), 'utf8'));
    expect(sidecar).toMatchObject({ concert_id: 8417, user_id: 'user-1' });
    expect(sidecar.files[0]).toMatchObject({ name: 'IMG_1.jpg', band_id: 92, band_name: 'Gojira' });
  });

  it('adds a sidecar entry built from the database row when the sidecar exists but never recorded this file', async () => {
    // Same failure, narrower trigger: the sidecar file is there, but this
    // particular filename has no entry in it. Probed directly: the pre-fix
    // route silently skipped this row too and still answered 200.
    const dir = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'concert-media.json'), JSON.stringify({
      version: 1, concert_id: 8417, user_id: 'user-1',
      concert: { date: '2026-06-12', venue: 'Sentrum Scene', city: 'Oslo', country: 'NO' },
      files: [],
    }));

    prisma.concertMedia.findMany = vi.fn(async () => [
      { id: 5, attendance_id: 1, rel_path: 'user-1/2026-06-12 Oslo - Gojira/IMG_1.jpg', filename: 'IMG_1.jpg',
        kind: 'PHOTO', sha256: 'h5', bytes: 1234, width: 4080, height: 3072, duration_ms: null,
        caption: null, taken_at: null, band_id: null,
        attendance_rel: {
          wishlist_rel: { user_id: 'user-1' },
          concert_rel: {
            id: 8417, concert_date: new Date('2026-06-12T19:00:00Z'), venue: 'Sentrum Scene', city: 'Oslo', country: 'NO',
            bands: [{ band_rel: { id: 92, name: 'Gojira' } }],
          },
        } },
    ]);
    prisma.concertMedia.update = vi.fn(async ({ data }) => ({ id: 5, ...data }));
    prisma.$transaction = vi.fn(async (fns) => Promise.all(fns.map((f) => (typeof f === 'function' ? f() : f))));

    await request(app())
      .patch('/data/concerts/media')
      .set(...authHeader({ id: 'user-1' }))
      .send({ ids: [5], band_id: 92 })
      .expect(200);

    const sidecar = JSON.parse(await readFile(join(dir, 'concert-media.json'), 'utf8'));
    expect(sidecar.files[0]).toMatchObject({ name: 'IMG_1.jpg', band_id: 92, band_name: 'Gojira', sha256: 'h5' });
  });

  it('waits on the show a file is in, even when the file is staying put', async () => {
    // Only a show a file was moved INTO used to be locked, so a caption, or a
    // band already on the bill, went through with no lock at all — against
    // rows read while another tag of the same files was halfway done.
    const dir = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
    await mkdir(dir, { recursive: true });
    prisma.concertMedia.findMany = vi.fn(async () => [
      { id: 5, attendance_id: 1, rel_path: 'user-1/2026-06-12 Oslo - Gojira/IMG_1.jpg', filename: 'IMG_1.jpg',
        kind: 'PHOTO', sha256: 'h5', bytes: 1234, width: null, height: null, duration_ms: null,
        caption: null, taken_at: null, band_id: null,
        attendance_rel: {
          wishlist_rel: { user_id: 'user-1' },
          concert_rel: {
            id: 8417, concert_date: new Date('2026-06-12T19:00:00Z'), venue: 'Sentrum Scene', city: 'Oslo', country: 'NO',
            bands: [{ band_rel: { id: 92, name: 'Gojira' } }],
          },
        } },
    ]);
    prisma.concertMedia.update = vi.fn(async ({ data }) => ({ id: 5, ...data }));
    prisma.$transaction = vi.fn(async (ops) => Promise.all(ops));

    const release = await acquire('attendance:1');
    let pending;
    try {
      pending = request(app())
        .patch('/data/concerts/media')
        .set(...authHeader({ id: 'user-1' }))
        .send({ ids: [5], caption: 'held up' })
        .then((r) => r);
      await vi.waitFor(() => expect(prisma.concertMedia.findMany).toHaveBeenCalledTimes(1));
      await sleep(30);
      // Stopped at the lock: the read made under it has not happened, and
      // nothing has been written.
      expect(prisma.concertMedia.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.concertMedia.update).not.toHaveBeenCalled();
    } finally {
      release();
    }

    expect((await pending).status).toBe(200);
    expect(prisma.concertMedia.findMany).toHaveBeenCalledTimes(2);
  });
});

describe('PATCH /media — an act from another stage that day', () => {
  // Graspop is stored as one concert row per act. The night's photographs were
  // uploaded with no band, so they sit on the WARGASM row; Dayseeker played the
  // same day, in the same city, on a row of its own. Tagging one of them as
  // Dayseeker used to be refused ("other show") — it now moves the file into
  // Dayseeker's show, which is where picking Dayseeker at upload would have
  // put it, and where the band view looks.
  const day = new Date('2025-06-22T00:00:00Z');
  const wargasmShow = {
    id: 900, concert_date: day, venue: 'Main Stage', city: 'Dessel', country: 'BE',
    bands: [{ band_rel: { id: 125, name: 'WARGASM' } }],
  };
  const dayseekerHome = (over = {}) => ({
    id: 41,
    concert_rel: {
      id: 901, concert_date: day, venue: 'Jupiler Stage', city: 'Dessel', country: 'BE',
      bands: [{ band_rel: { id: 501, name: 'Dayseeker' } }],
      ...over,
    },
  });
  const srcRel = 'user-1/2025-06-22 Dessel - WARGASM';
  const srcDir = () => join(root, 'archive', srcRel);
  const row = (over = {}) => ({
    id: 5, attendance_id: 40, rel_path: `${srcRel}/IMG_1.jpg`, filename: 'IMG_1.jpg',
    kind: 'PHOTO', sha256: 'h5', bytes: 5, width: null, height: null, duration_ms: null,
    caption: null, song: null, taken_at: null, band_id: null,
    attendance_rel: { wishlist_rel: { user_id: 'user-1' }, concert_rel: wargasmShow },
    ...over,
  });

  // The file on disk, and a sidecar that records it with a caption edited by
  // hand — which must travel with it rather than be rebuilt from the row.
  const seed = async (files = [row()]) => {
    await mkdir(srcDir(), { recursive: true });
    for (const f of files) await writeFile(join(root, 'archive', f.rel_path), `bytes-${f.id}`);
    await writeFile(join(srcDir(), 'concert-media.json'), JSON.stringify({
      version: 1, concert_id: 900, user_id: 'user-1',
      concert: { date: '2025-06-22', venue: 'Main Stage', city: 'Dessel', country: 'BE' },
      files: files.map((f) => ({ name: f.filename, kind: f.kind, band_id: null, band_name: null, caption: 'hand-edited', song: null, sha256: f.sha256 })),
    }));
  };

  const mockDb = ({ rows = [row()], inHome = [], homes = [dayseekerHome()] } = {}) => {
    prisma.concertMedia.findMany = vi.fn(async ({ where }) => (where.id ? rows : inHome));
    prisma.concertAttendance.findMany = vi.fn(async () => homes);
    prisma.concertMedia.update = vi.fn(async ({ where, data }) => ({ id: where.id, ...data }));
    prisma.$transaction = vi.fn(async (ops) => Promise.all(ops));
  };

  const tag = (body) => request(app())
    .patch('/data/concerts/media')
    .set(...authHeader({ id: 'user-1' }))
    .send(body);

  const exists = (p) => readFile(p).then(() => true, () => false);
  const sidecarAt = async (absDir) => JSON.parse(await readFile(join(absDir, 'concert-media.json'), 'utf8'));

  it('moves the photo into the act\'s own show and tags it there', async () => {
    await seed();
    mockDb();

    const res = await tag({ ids: [5], band_id: 501 }).expect(200);
    expect(res.body.data).toMatchObject({ updated: 1, moved: 1 });

    const { data } = prisma.concertMedia.update.mock.calls[0][0];
    expect(data).toMatchObject({ band_id: 501, attendance_id: 41, filename: 'IMG_1.jpg' });
    expect(await readFile(join(root, 'archive', data.rel_path), 'utf8')).toBe('bytes-5');
    expect(await exists(join(srcDir(), 'IMG_1.jpg'))).toBe(false);

    // The destination's sidecar names Dayseeker's concert, files the entry
    // under Dayseeker from its own bill, and kept the hand-edited caption.
    const dest = await sidecarAt(join(root, 'archive', dirname(data.rel_path)));
    expect(dest).toMatchObject({ concert_id: 901, user_id: 'user-1' });
    expect(dest.files).toEqual([expect.objectContaining({
      name: 'IMG_1.jpg', band_id: 501, band_name: 'Dayseeker', caption: 'hand-edited',
    })]);
    // And the show it left no longer claims it.
    expect((await sidecarAt(srcDir())).files).toEqual([]);
  });

  it('moves only the files whose own show lacks the act', async () => {
    const own = row({
      id: 6, attendance_id: 41, rel_path: 'user-1/2025-06-22 Dessel - Dayseeker/IMG_2.jpg', filename: 'IMG_2.jpg',
      sha256: 'h6', attendance_rel: { wishlist_rel: { user_id: 'user-1' }, concert_rel: dayseekerHome().concert_rel },
    });
    await seed();
    await mkdir(join(root, 'archive', 'user-1/2025-06-22 Dessel - Dayseeker'), { recursive: true });
    await writeFile(join(root, 'archive', own.rel_path), 'bytes-6');
    mockDb({ rows: [row(), own], inHome: [{ filename: 'IMG_2.jpg', rel_path: own.rel_path, sha256: 'h6' }] });

    const res = await tag({ ids: [5, 6], band_id: 501 }).expect(200);
    expect(res.body.data).toMatchObject({ updated: 2, moved: 1 });

    const byId = Object.fromEntries(prisma.concertMedia.update.mock.calls.map(([c]) => [c.where.id, c.data]));
    expect(byId[6]).toEqual({ band_id: 501 });
    expect(byId[5]).toMatchObject({ attendance_id: 41, rel_path: 'user-1/2025-06-22 Dessel - Dayseeker/IMG_1.jpg' });
  });

  it('carries a video\'s poster and web rendition with it', async () => {
    // Nothing on this server can make another poster, so one left behind is
    // lost; the rendition is only CPU, but minutes of it for a big clip.
    const clip = row({ kind: 'VIDEO', rel_path: `${srcRel}/VID_1.mp4`, filename: 'VID_1.mp4' });
    await seed([clip]);
    await mkdir(join(srcDir(), '.posters'), { recursive: true });
    await mkdir(join(srcDir(), '.web'), { recursive: true });
    await writeFile(join(srcDir(), '.posters', 'VID_1.mp4.webp'), 'poster');
    await writeFile(join(srcDir(), '.web', 'VID_1.mp4.mp4'), 'rendition');
    mockDb({ rows: [clip] });

    await tag({ ids: [5], band_id: 501 }).expect(200);

    const destDir = join(root, 'archive', dirname(prisma.concertMedia.update.mock.calls[0][0].data.rel_path));
    expect(await readFile(join(destDir, '.posters', 'VID_1.mp4.webp'), 'utf8')).toBe('poster');
    expect(await readFile(join(destDir, '.web', 'VID_1.mp4.mp4'), 'utf8')).toBe('rendition');
    expect(await exists(join(srcDir(), '.posters', 'VID_1.mp4.webp'))).toBe(false);
    expect(await exists(join(srcDir(), '.web', 'VID_1.mp4.mp4'))).toBe(false);
  });

  it('points a video\'s waiting clip request at where the tag just moved it', async () => {
    // A share to a moment of this video was asked for, but the rendition
    // service has not cut it yet — the request still names the show the file
    // is about to leave. Left alone, the service would keep trying to read a
    // path that no longer has anything in it.
    const clip = row({ kind: 'VIDEO', rel_path: `${srcRel}/VID_1.mp4`, filename: 'VID_1.mp4' });
    await seed([clip]);
    mockDb({ rows: [clip] });
    await mkdir(clipCacheRoot(), { recursive: true });
    await writeFile(clipFiles(9).request, `${JSON.stringify({
      id: 9, rel_path: clip.rel_path, start_ms: 1000, end_ms: 5000,
      expires_at: new Date('2099-01-01T00:00:00Z').toISOString(),
    })}\n`);

    await tag({ ids: [5], band_id: 501 }).expect(200);

    const destRelPath = prisma.concertMedia.update.mock.calls[0][0].data.rel_path;
    const written = await readFile(clipFiles(9).request, 'utf8');
    expect(parseClipRequest('9.json', written).rel_path).toBe(destRelPath);
  });

  it('puts a clip request back where it pointed when the database write fails', async () => {
    const clip = row({ kind: 'VIDEO', rel_path: `${srcRel}/VID_1.mp4`, filename: 'VID_1.mp4' });
    await seed([clip]);
    mockDb({ rows: [clip] });
    prisma.$transaction = vi.fn(async () => { throw new Error('connection reset'); });
    await mkdir(clipCacheRoot(), { recursive: true });
    await writeFile(clipFiles(9).request, `${JSON.stringify({
      id: 9, rel_path: clip.rel_path, start_ms: 1000, end_ms: 5000,
      expires_at: new Date('2099-01-01T00:00:00Z').toISOString(),
    })}\n`);

    await tag({ ids: [5], band_id: 501 }).expect(500);

    const written = await readFile(clipFiles(9).request, 'utf8');
    expect(parseClipRequest('9.json', written).rel_path).toBe(clip.rel_path);
  });

  it('picks a free name when the act\'s show already has a file called that', async () => {
    const destRel = 'user-1/2025-06-22 Dessel - Dayseeker';
    await seed();
    await mkdir(join(root, 'archive', destRel), { recursive: true });
    await writeFile(join(root, 'archive', destRel, 'IMG_1.jpg'), 'theirs');
    mockDb({ inHome: [{ filename: 'IMG_1.jpg', rel_path: `${destRel}/IMG_1.jpg`, sha256: 'different' }] });

    await tag({ ids: [5], band_id: 501 }).expect(200);

    const { data } = prisma.concertMedia.update.mock.calls[0][0];
    expect(data.filename).toBe('IMG_1 (2).jpg');
    expect(await readFile(join(root, 'archive', destRel, 'IMG_1.jpg'), 'utf8')).toBe('theirs');
    expect(await readFile(join(root, 'archive', destRel, 'IMG_1 (2).jpg'), 'utf8')).toBe('bytes-5');
  });

  it('moves nothing when that show already holds the same photograph', async () => {
    // Uploaded to both rows. Moving it would put two copies in one night.
    await seed();
    mockDb({ inHome: [{ filename: 'other-name.jpg', rel_path: 'user-1/x/other-name.jpg', sha256: 'h5' }] });

    const res = await tag({ ids: [5], band_id: 501 }).expect(409);
    expect(res.body.message ?? res.body.error).toMatch(/IMG_1\.jpg/);
    expect(await exists(join(srcDir(), 'IMG_1.jpg'))).toBe(true);
    expect(prisma.concertMedia.update).not.toHaveBeenCalled();
  });

  it('refuses an act that played no show of yours that day in that city', async () => {
    await seed();
    mockDb({ homes: [dayseekerHome({ concert_date: new Date('2025-06-21T00:00:00Z') }), dayseekerHome({ city: 'Antwerp' })] });

    await tag({ ids: [5], band_id: 501 }).expect(400);
    expect(await exists(join(srcDir(), 'IMG_1.jpg'))).toBe(true);
    expect(prisma.concertMedia.update).not.toHaveBeenCalled();
  });

  it('puts the file and both sidecars back when the database write fails', async () => {
    await seed();
    mockDb();
    prisma.$transaction = vi.fn(async () => { throw new Error('connection reset'); });

    await tag({ ids: [5], band_id: 501 }).expect(500);

    expect(await readFile(join(srcDir(), 'IMG_1.jpg'), 'utf8')).toBe('bytes-5');
    expect((await sidecarAt(srcDir())).files).toEqual([expect.objectContaining({ name: 'IMG_1.jpg', caption: 'hand-edited' })]);
    const destDir = join(root, 'archive', 'user-1', (await readdir(join(root, 'archive', 'user-1')))
      .find((d) => d.includes('Dayseeker')));
    expect(await exists(join(destDir, 'IMG_1.jpg'))).toBe(false);
    expect((await sidecarAt(destDir)).files).toEqual([]);
  });

  it('says so when the archive no longer has the file, and moves nothing', async () => {
    await seed([]);
    mockDb();

    const res = await tag({ ids: [5], band_id: 501 }).expect(409);
    expect(res.body.message ?? res.body.error).toMatch(/no longer in the archive/);
    expect(prisma.concertMedia.update).not.toHaveBeenCalled();
  });
});

describe('PATCH /media — two requests over the same files', () => {
  // The festival day again. The night's photograph was uploaded to WARGASM's
  // row, attendance 40, and Dayseeker played the same day on another stage,
  // attendance 41: tagging it Dayseeker moves it, tagging it WARGASM does not.
  const day = new Date('2025-06-22T00:00:00Z');
  const concerts = {
    40: {
      id: 900, concert_date: day, venue: 'Main Stage', city: 'Dessel', country: 'BE',
      bands: [{ band_rel: { id: 125, name: 'WARGASM' } }],
    },
    41: {
      id: 901, concert_date: day, venue: 'Jupiler Stage', city: 'Dessel', country: 'BE',
      bands: [{ band_rel: { id: 501, name: 'Dayseeker' } }],
    },
  };
  const folder = { 40: 'user-1/2025-06-22 Dessel - WARGASM', 41: 'user-1/2025-06-22 Dessel - Dayseeker' };
  const abs = (rel) => join(root, 'archive', rel);
  const exists = (p) => readFile(p).then(() => true, () => false);
  const sidecarIn = async (attendanceId) => JSON.parse(await readFile(
    join(abs(folder[attendanceId]), 'concert-media.json'), 'utf8',
  ).catch(() => '{"files":[]}'));

  // The photograph as the index has it, in whichever show it is in by then.
  const photo = (attendanceId, over = {}) => ({
    id: 5, attendance_id: attendanceId, rel_path: `${folder[attendanceId]}/IMG_1.jpg`, filename: 'IMG_1.jpg',
    kind: 'PHOTO', sha256: 'h5', bytes: 14, width: null, height: null, duration_ms: null,
    caption: null, song: null, taken_at: null, band_id: null, ...over,
  });
  const withShow = (r) => ({
    ...r, attendance_rel: { wishlist_rel: { user_id: 'user-1' }, concert_rel: concerts[r.attendance_id] },
  });

  // The file in that show's folder, listed in its sidecar.
  const seed = async (attendanceId) => {
    const dir = abs(folder[attendanceId]);
    const c = concerts[attendanceId];
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'IMG_1.jpg'), 'the photograph');
    await writeFile(join(dir, 'concert-media.json'), JSON.stringify({
      version: 1, concert_id: c.id, user_id: 'user-1',
      concert: { date: '2025-06-22', venue: c.venue, city: c.city, country: c.country },
      files: [{ name: 'IMG_1.jpg', kind: 'PHOTO', band_id: null, band_name: null, caption: '', song: null, sha256: 'h5' }],
    }));
  };

  const tag = (body) => request(app())
    .patch('/data/concerts/media')
    .set(...authHeader({ id: 'user-1' }))
    .send(body);

  beforeEach(() => {
    // The caller's shows with the band on the bill, as the real query finds them.
    prisma.concertAttendance.findMany = vi.fn(async ({ where }) => Object.entries(concerts)
      .filter(([, c]) => c.bands.some((b) => b.band_rel.id === where.concert_rel.bands.some.band))
      .map(([id, c]) => ({ id: Number(id), concert_rel: c })));
    prisma.concertMedia.update = vi.fn(async ({ where, data }) => ({ id: where.id, ...data }));
    prisma.$transaction = vi.fn(async (ops) => Promise.all(ops));
  });

  it('ends with the index, the files and the sidecars agreeing when two tags race', async () => {
    // A stand-in for the table that answers from what has been committed, so
    // each request reads what the other has done, or has not done yet.
    const table = new Map([[5, photo(40)]]);
    prisma.concertMedia.findMany = vi.fn(async ({ where }) => (where.id
      ? where.id.in.filter((id) => table.has(id)).map((id) => withShow({ ...table.get(id) }))
      : [...table.values()].filter((r) => r.attendance_id === where.attendance_id)));
    // Queued as Prisma's are, and committed only after a moment: long enough
    // for the other request's reads to land first, which is the race.
    prisma.concertMedia.update = vi.fn(({ where, data }) => ({ where, data }));
    prisma.$transaction = vi.fn(async (ops) => {
      await sleep(25);
      return ops.map(({ where, data }) => Object.assign(table.get(where.id), data));
    });
    await seed(40);

    // Dayseeker, and in the same breath WARGASM: a double-press in the sweep.
    const [a, b] = await Promise.all([tag({ ids: [5], band_id: 501 }), tag({ ids: [5], band_id: 125 })]);
    expect([a.status, b.status]).toEqual([200, 200]);

    // Whichever landed last, the file is in the folder of the show the index
    // says, that show's bill has the band it is tagged with, and that show's
    // sidecar lists it under that band. The other show has neither the file
    // nor an entry for it.
    const row = table.get(5);
    const other = row.attendance_id === 40 ? 41 : 40;
    expect(dirname(row.rel_path)).toBe(folder[row.attendance_id]);
    expect(await readFile(abs(row.rel_path), 'utf8')).toBe('the photograph');
    expect(concerts[row.attendance_id].bands.map((x) => x.band_rel.id)).toContain(row.band_id);
    expect((await sidecarIn(row.attendance_id)).files).toEqual([
      expect.objectContaining({ name: row.filename, band_id: row.band_id }),
    ]);
    expect((await sidecarIn(other)).files).toEqual([]);
    expect(await exists(abs(`${folder[other]}/IMG_1.jpg`))).toBe(false);
  });

  it('waits on the folder lock before giving a show with no media a folder', async () => {
    // Dayseeker's show has nothing yet, so the move chooses its folder, and
    // an upload to another show deriving the same name may be choosing it
    // too. Holding that show's lock alone does not keep that upload out.
    const table = new Map([[5, photo(40)]]);
    prisma.concertMedia.findMany = vi.fn(async ({ where }) => (where.id
      ? where.id.in.filter((id) => table.has(id)).map((id) => withShow({ ...table.get(id) }))
      : [...table.values()].filter((r) => r.attendance_id === where.attendance_id)));
    await seed(40);

    const release = await acquire('showdir:user-1');
    let pending;
    try {
      pending = tag({ ids: [5], band_id: 501 }).then((r) => r);
      await sleep(50);
      expect(await exists(abs(`${folder[41]}/IMG_1.jpg`))).toBe(false);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    } finally {
      release();
    }

    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ moved: 1 });
    expect(await exists(abs(`${folder[41]}/IMG_1.jpg`))).toBe(true);
  });

  it('works from the files as they are once the locks are held, not as first read', async () => {
    // First read in WARGASM's show; by the time the locks are held another
    // tag has moved it into Dayseeker's. Worked from the first read, this
    // "moved" it again out of a folder it had already left, and failed on a
    // file that was not there.
    await seed(41);
    const reads = [photo(40), photo(41, { band_id: 501 })];
    let n = 0;
    prisma.concertMedia.findMany = vi.fn(async ({ where }) => (where.id
      ? [withShow(reads[Math.min(n++, reads.length - 1)])]
      : []));

    const res = await tag({ ids: [5], band_id: 501, caption: 'second pass' }).expect(200);

    expect(res.body.data).toMatchObject({ updated: 1, moved: 0 });
    expect(prisma.concertMedia.update.mock.calls[0][0].data).toEqual({ band_id: 501, caption: 'second pass' });
    expect((await sidecarIn(41)).files).toEqual([
      expect.objectContaining({ name: 'IMG_1.jpg', band_id: 501, caption: 'second pass' }),
    ]);
    expect(await exists(join(abs(folder[40]), 'concert-media.json'))).toBe(false);
  });

  it('lets go and locks again when a file has moved to a show it had not locked', async () => {
    // A caption only, so the one show locked is the one the file was first
    // read in. Under that lock the file turns out to have moved on: the
    // request has to let go, wait its turn at the show the file is in now,
    // and write that show's sidecar, not the one the file left.
    await seed(41);
    const reads = [photo(40), photo(41)];
    let n = 0;
    prisma.concertMedia.findMany = vi.fn(async () => [withShow(reads[Math.min(n++, reads.length - 1)])]);

    const release = await acquire('attendance:41');
    let pending;
    try {
      pending = tag({ ids: [5], caption: 'found it' }).then((r) => r);
      await vi.waitFor(() => expect(prisma.concertMedia.findMany).toHaveBeenCalledTimes(2));
      await sleep(30);
      // Saw the move under the first lock, and is now waiting on the file's
      // new show without having written anything...
      expect(prisma.concertMedia.findMany).toHaveBeenCalledTimes(2);
      expect(prisma.concertMedia.update).not.toHaveBeenCalled();
      // ...having let the first one go.
      expect(await isFree(40)).toBe(true);
    } finally {
      release();
    }

    expect((await pending).status).toBe(200);
    expect((await sidecarIn(41)).files).toEqual([expect.objectContaining({ name: 'IMG_1.jpg', caption: 'found it' })]);
    expect(await exists(join(abs(folder[40]), 'concert-media.json'))).toBe(false);
  });

  it('gives up with a 409 when the files will not hold still, and holds nothing after', async () => {
    // Every read under the locks finds the file somewhere the last attempt
    // did not lock.
    let n = 0;
    prisma.concertMedia.findMany = vi.fn(async () => [withShow(photo(40 + (n++ % 2)))]);

    const res = await tag({ ids: [5], caption: 'never lands' }).expect(409);

    expect(res.body.error).toBe('Those files changed while they were being tagged — try again');
    // One read to choose the locks, then one under each of three attempts.
    expect(prisma.concertMedia.findMany).toHaveBeenCalledTimes(4);
    expect(prisma.concertMedia.update).not.toHaveBeenCalled();
    expect(await isFree(40)).toBe(true);
    expect(await isFree(41)).toBe(true);
  });

  it('answers 404 when a file is deleted while the request waits for its locks', async () => {
    // All or nothing, as when the id was missing from the start.
    let n = 0;
    prisma.concertMedia.findMany = vi.fn(async () => (n++ === 0 ? [withShow(photo(40))] : []));

    await tag({ ids: [5], caption: 'too late' }).expect(404);
    expect(prisma.concertMedia.update).not.toHaveBeenCalled();
  });
});

describe('PATCH /media — the song a video is of', () => {
  // The case this exists for: a video of a whole song. The band tag says who
  // was on stage, the song tag says which three minutes of their set this is.
  const dirFor = () => join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');

  const videoRow = (over = {}) => ({
    id: 5,
    attendance_id: 1,
    rel_path: 'user-1/2026-06-12 Oslo - Gojira/VID_1.mp4',
    filename: 'VID_1.mp4',
    kind: 'VIDEO',
    sha256: 'h5',
    bytes: 99999,
    width: 1920,
    height: 1080,
    duration_ms: 214000,
    caption: null,
    taken_at: null,
    band_id: 92,
    song: null,
    attendance_rel: {
      wishlist_rel: { user_id: 'user-1' },
      concert_rel: {
        id: 8417,
        concert_date: new Date('2026-06-12T19:00:00Z'),
        venue: 'Sentrum Scene',
        city: 'Oslo',
        country: 'NO',
        bands: [{ band_rel: { id: 92, name: 'Gojira' } }],
      },
    },
    ...over,
  });

  beforeEach(async () => {
    await mkdir(dirFor(), { recursive: true });
    prisma.concertMedia.update = vi.fn(async ({ data }) => ({ id: 5, ...data }));
    prisma.$transaction = vi.fn(async (fns) => Promise.all(fns.map((f) => (typeof f === 'function' ? f() : f))));
  });

  it('writes the song to Postgres and to the sidecar', async () => {
    prisma.concertMedia.findMany = vi.fn(async () => [videoRow()]);

    await request(app())
      .patch('/data/concerts/media')
      .set(...authHeader({ id: 'user-1' }))
      .send({ ids: [5], song: 'Stranded' })
      .expect(200);

    expect(prisma.concertMedia.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ song: 'Stranded' }) }),
    );
    const sidecar = JSON.parse(await readFile(join(dirFor(), 'concert-media.json'), 'utf8'));
    expect(sidecar.files[0]).toMatchObject({ name: 'VID_1.mp4', song: 'Stranded' });
  });

  it('trims the song and reads an empty one as no song at all', async () => {
    // The picker sends '' for "No song", and a name arriving with whitespace
    // would sort and compare as a different song from the same one typed clean.
    prisma.concertMedia.findMany = vi.fn(async () => [videoRow({ song: 'Stranded' })]);

    await request(app())
      .patch('/data/concerts/media')
      .set(...authHeader({ id: 'user-1' }))
      .send({ ids: [5], song: '   ' })
      .expect(200);

    expect(prisma.concertMedia.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ song: null }) }),
    );
  });

  it('refuses a song on a photograph', async () => {
    // A still is not "of" a song the way a recording of one is, and allowing
    // it would put a song label on the hundreds of photos in a festival import.
    prisma.concertMedia.findMany = vi.fn(async () => [
      videoRow({ kind: 'PHOTO', filename: 'IMG_1.jpg', rel_path: 'user-1/2026-06-12 Oslo - Gojira/IMG_1.jpg' }),
    ]);

    const res = await request(app())
      .patch('/data/concerts/media')
      .set(...authHeader({ id: 'user-1' }))
      .send({ ids: [5], song: 'Stranded' })
      .expect(400);

    // Asserted on the message, not just the status: an unrecognised `song` key
    // already 400s as "Nothing to change", so a status-only check here passed
    // before any of this was implemented.
    expect(res.body.error).toMatch(/video/i);
    expect(prisma.concertMedia.update).not.toHaveBeenCalled();
  });

  it('refuses a song on a video with no band to hang it on', async () => {
    // "Stranded" on a four-act festival day names nobody: the same song title
    // can appear on two bills, and the band view is what a song is read under.
    prisma.concertMedia.findMany = vi.fn(async () => [videoRow({ band_id: null })]);

    const res = await request(app())
      .patch('/data/concerts/media')
      .set(...authHeader({ id: 'user-1' }))
      .send({ ids: [5], song: 'Stranded' })
      .expect(400);

    expect(res.body.error).toMatch(/band/i);
    expect(prisma.concertMedia.update).not.toHaveBeenCalled();
  });

  it('accepts a song and the band it belongs to in one request', async () => {
    // Tagging an untagged video is one action in the lightbox, so the band
    // arriving in the same patch has to satisfy the has-a-band rule above.
    prisma.concertMedia.findMany = vi.fn(async () => [videoRow({ band_id: null })]);

    await request(app())
      .patch('/data/concerts/media')
      .set(...authHeader({ id: 'user-1' }))
      .send({ ids: [5], band_id: 92, song: 'Stranded' })
      .expect(200);

    expect(prisma.concertMedia.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ band_id: 92, song: 'Stranded' }) }),
    );
  });

  it('drops the song when the band it belonged to is cleared', async () => {
    // Untagging the band leaves a song with no artist — the exact state the
    // rule above refuses to create, so it must not be reachable by this route
    // either. The sidecar is the record of truth, so it has to forget it too.
    prisma.concertMedia.findMany = vi.fn(async () => [videoRow({ song: 'Stranded' })]);

    await request(app())
      .patch('/data/concerts/media')
      .set(...authHeader({ id: 'user-1' }))
      .send({ ids: [5], band_id: null })
      .expect(200);

    expect(prisma.concertMedia.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ band_id: null, song: null }) }),
    );
    const sidecar = JSON.parse(await readFile(join(dirFor(), 'concert-media.json'), 'utf8'));
    expect(sidecar.files[0]).toMatchObject({ name: 'VID_1.mp4', song: null });
  });
});

describe('PATCH /media — the recap\'s picks, and the moment of a video it plays', () => {
  // Picks are typed by hand like a caption, so they follow a caption's rule:
  // Postgres and the sidecar both, or a rebuild quietly unpicks the year.
  const dirFor = () => join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');

  const row = (over = {}) => ({
    id: 5,
    attendance_id: 1,
    rel_path: 'user-1/2026-06-12 Oslo - Gojira/VID_1.mp4',
    filename: 'VID_1.mp4',
    kind: 'VIDEO',
    sha256: 'h5',
    bytes: 99999,
    width: 1920,
    height: 1080,
    duration_ms: 214000,
    caption: null,
    taken_at: null,
    band_id: 92,
    song: null,
    picked: false,
    moment_start_ms: null,
    moment_end_ms: null,
    attendance_rel: {
      wishlist_rel: { user_id: 'user-1' },
      concert_rel: {
        id: 8417,
        concert_date: new Date('2026-06-12T19:00:00Z'),
        venue: 'Sentrum Scene',
        city: 'Oslo',
        country: 'NO',
        bands: [{ band_rel: { id: 92, name: 'Gojira' } }],
      },
    },
    ...over,
  });
  const photo = (over = {}) => row({
    kind: 'PHOTO', filename: 'IMG_1.jpg', rel_path: 'user-1/2026-06-12 Oslo - Gojira/IMG_1.jpg', duration_ms: null, ...over,
  });
  const readSidecarFile = async () => JSON.parse(await readFile(join(dirFor(), 'concert-media.json'), 'utf8'));
  const patch = (body) => request(app())
    .patch('/data/concerts/media')
    .set(...authHeader({ id: 'user-1' }))
    .send(body);

  beforeEach(async () => {
    await mkdir(dirFor(), { recursive: true });
    prisma.concertMedia.update = vi.fn(async ({ data }) => ({ id: 5, ...data }));
    prisma.$transaction = vi.fn(async (fns) => Promise.all(fns.map((f) => (typeof f === 'function' ? f() : f))));
  });

  it('picks a file in Postgres and in the sidecar', async () => {
    prisma.concertMedia.findMany = vi.fn(async () => [photo()]);

    await patch({ ids: [5], picked: true }).expect(200);

    expect(prisma.concertMedia.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ picked: true }) }),
    );
    expect((await readSidecarFile()).files[0]).toMatchObject({ name: 'IMG_1.jpg', picked: true });
  });

  it('unpicks one the same way', async () => {
    prisma.concertMedia.findMany = vi.fn(async () => [photo({ picked: true })]);

    await patch({ ids: [5], picked: false }).expect(200);

    expect(prisma.concertMedia.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ picked: false }) }),
    );
    expect((await readSidecarFile()).files[0]).toMatchObject({ picked: false });
  });

  it('picks a selection at once', async () => {
    // Three tiles ticked in the grid and starred together is the quick way
    // through a night, and nothing about a pick is particular to one file.
    prisma.concertMedia.findMany = vi.fn(async () => [
      photo(),
      photo({ id: 6, filename: 'IMG_2.jpg', rel_path: 'user-1/2026-06-12 Oslo - Gojira/IMG_2.jpg' }),
    ]);

    await patch({ ids: [5, 6], picked: true }).expect(200);

    expect(prisma.concertMedia.update).toHaveBeenCalledTimes(2);
    const { files } = await readSidecarFile();
    expect(files.map((f) => [f.name, f.picked])).toEqual([['IMG_1.jpg', true], ['IMG_2.jpg', true]]);
  });

  it('refuses a pick sent as a string', async () => {
    // "false" is truthy. Taken as it came, it would pick the file it was
    // sent to unpick.
    prisma.concertMedia.findMany = vi.fn(async () => [photo()]);

    await patch({ ids: [5], picked: 'false' }).expect(400);

    expect(prisma.concertMedia.update).not.toHaveBeenCalled();
  });

  it('writes a video\'s moment to Postgres and to the sidecar', async () => {
    prisma.concertMedia.findMany = vi.fn(async () => [row()]);

    await patch({ ids: [5], moment_start_ms: 83000, moment_end_ms: 95000 }).expect(200);

    expect(prisma.concertMedia.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ moment_start_ms: 83000, moment_end_ms: 95000 }),
    }));
    expect((await readSidecarFile()).files[0]).toMatchObject({ moment_start_ms: 83000, moment_end_ms: 95000 });
  });

  it('ends a moment asked to run past the video on its last frame', async () => {
    prisma.concertMedia.findMany = vi.fn(async () => [row()]);

    await patch({ ids: [5], moment_start_ms: 204000, moment_end_ms: 214040 }).expect(200);

    expect(prisma.concertMedia.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ moment_start_ms: 204000, moment_end_ms: 214000 }),
    }));
  });

  it('clears a moment with two nulls, in both places', async () => {
    prisma.concertMedia.findMany = vi.fn(async () => [row({ moment_start_ms: 83000, moment_end_ms: 95000 })]);

    await patch({ ids: [5], moment_start_ms: null, moment_end_ms: null }).expect(200);

    expect(prisma.concertMedia.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ moment_start_ms: null, moment_end_ms: null }),
    }));
    expect((await readSidecarFile()).files[0]).toMatchObject({ moment_start_ms: null, moment_end_ms: null });
  });

  it('keeps the moment a video already has when it is only unpicked', async () => {
    // The two are apart on purpose: finding the moment was the work, and
    // unpicking a clip for a week should not throw it away.
    await writeFile(join(dirFor(), 'concert-media.json'), JSON.stringify({
      version: 1, concert_id: 8417, user_id: 'user-1',
      concert: { date: '2026-06-12', venue: 'Sentrum Scene', city: 'Oslo', country: 'NO' },
      files: [{
        name: 'VID_1.mp4', kind: 'VIDEO', band_id: 92, band_name: 'Gojira', caption: '', song: null,
        sha256: 'h5', bytes: 99999, width: 1920, height: 1080, duration_ms: 214000, taken_at: null,
        picked: true, moment_start_ms: 83000, moment_end_ms: 95000,
      }],
    }));
    prisma.concertMedia.findMany = vi.fn(async () => [row({ picked: true, moment_start_ms: 83000, moment_end_ms: 95000 })]);

    await patch({ ids: [5], picked: false }).expect(200);

    const { data } = prisma.concertMedia.update.mock.calls[0][0];
    expect(data).not.toHaveProperty('moment_start_ms');
    expect((await readSidecarFile()).files[0]).toMatchObject({ picked: false, moment_start_ms: 83000, moment_end_ms: 95000 });
  });

  it('carries a pick and a moment from the row into a sidecar that never recorded the file', async () => {
    // The entry is built from the row when the sidecar has none, and a
    // caption edit on such a file must not come out of it unpicked.
    prisma.concertMedia.findMany = vi.fn(async () => [row({ picked: true, moment_start_ms: 83000, moment_end_ms: 95000 })]);

    await patch({ ids: [5], caption: 'the breakdown' }).expect(200);

    expect((await readSidecarFile()).files[0]).toMatchObject({
      caption: 'the breakdown', picked: true, moment_start_ms: 83000, moment_end_ms: 95000,
    });
  });

  it('refuses a moment on a photograph', async () => {
    prisma.concertMedia.findMany = vi.fn(async () => [photo()]);

    const res = await patch({ ids: [5], moment_start_ms: 0, moment_end_ms: 5000 }).expect(400);

    expect(res.body.error).toMatch(/video/i);
    expect(prisma.concertMedia.update).not.toHaveBeenCalled();
  });

  it('refuses one moment for several videos, before reading any of them', async () => {
    prisma.concertMedia.findMany = vi.fn(async () => [row(), row({ id: 6, filename: 'VID_2.mp4' })]);

    const res = await patch({ ids: [5, 6], moment_start_ms: 0, moment_end_ms: 5000 }).expect(400);

    expect(res.body.error).toMatch(/one file at a time/);
    expect(prisma.concertMedia.findMany).not.toHaveBeenCalled();
  });

  it('refuses half a moment', async () => {
    prisma.concertMedia.findMany = vi.fn(async () => [row()]);

    const res = await patch({ ids: [5], moment_start_ms: 83000 }).expect(400);

    expect(res.body.error).toMatch(/both/);
    expect(prisma.concertMedia.update).not.toHaveBeenCalled();
  });

  it('refuses a moment longer than a slide should run', async () => {
    prisma.concertMedia.findMany = vi.fn(async () => [row()]);

    const res = await patch({ ids: [5], moment_start_ms: 0, moment_end_ms: 45000 }).expect(400);

    expect(res.body.error).toMatch(/at most/);
    expect(prisma.concertMedia.update).not.toHaveBeenCalled();
  });
});

describe('DELETE /media/:id', () => {
  it('removes the row, the sidecar entry and the file together', async () => {
    // All three or none. A row without a file is a broken tile; a file without
    // a row is invisible until the next rebuild.
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(201);

    const dir = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
    prisma.concertMedia.findUnique = vi.fn(async () => ({
      id: 1, attendance_id: 1, filename: 'IMG_1.jpg',
      rel_path: 'user-1/2026-06-12 Oslo - Gojira/IMG_1.jpg',
      attendance_rel: { wishlist_rel: { user_id: 'user-1' } },
    }));
    prisma.concertMedia.delete = vi.fn(async () => ({ id: 1 }));

    await request(app())
      .delete('/data/concerts/media/1')
      .set(...authHeader({ id: 'user-1' }))
      .expect(200);

    expect(await readdir(dir)).not.toContain('IMG_1.jpg');
    const sidecar = JSON.parse(await readFile(join(dir, 'concert-media.json'), 'utf8'));
    expect(sidecar.files).toHaveLength(0);
  });

  it('removes a video\'s poster frame along with the video', async () => {
    // The poster is not derived from the video — there is no ffmpeg here to
    // decode one — so it lives in the archive beside it and does not get
    // regenerated. Left behind, it is a frame from a video that no longer
    // exists, syncing to Drive forever with nothing to point it at.
    const poster = await (await import('sharp')).default(
      { create: { width: 1920, height: 1080, channels: 3, background: '#222' } }).jpeg().toBuffer();

    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .attach('files', Buffer.from('fake mp4'), { filename: 'VID_1.mp4', contentType: 'video/mp4' })
      .attach('posters', poster, { filename: 'VID_1.mp4.webp', contentType: 'image/webp' })
      .expect(201);

    const dir = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
    expect(await readdir(join(dir, '.posters'))).toContain('VID_1.mp4.webp');

    prisma.concertMedia.findUnique = vi.fn(async () => ({
      id: 1, attendance_id: 1, filename: 'VID_1.mp4', kind: 'VIDEO',
      rel_path: 'user-1/2026-06-12 Oslo - Gojira/VID_1.mp4',
      attendance_rel: { wishlist_rel: { user_id: 'user-1' } },
    }));
    prisma.concertMedia.delete = vi.fn(async () => ({ id: 1 }));

    await request(app())
      .delete('/data/concerts/media/1')
      .set(...authHeader({ id: 'user-1' }))
      .expect(200);

    expect(await readdir(join(dir, '.posters'))).not.toContain('VID_1.mp4.webp');
  });

  // The two shows these tests move a file between, and the file as the index
  // has it in either.
  const gojira = 'user-1/2026-06-12 Oslo - Gojira';
  const alcest = 'user-1/2026-06-13 Oslo - Alcest';
  const photoIn = (attendanceId, folderRel) => ({
    id: 1, attendance_id: attendanceId, filename: 'IMG_1.jpg', kind: 'PHOTO',
    rel_path: `${folderRel}/IMG_1.jpg`,
    attendance_rel: { wishlist_rel: { user_id: 'user-1' } },
  });
  const seedPhoto = async (folderRel) => {
    const dir = join(root, 'archive', folderRel);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'IMG_1.jpg'), 'the photograph');
    await writeFile(join(dir, 'concert-media.json'), JSON.stringify({
      version: 1, concert_id: 1, user_id: 'user-1', concert: {}, files: [{ name: 'IMG_1.jpg', kind: 'PHOTO' }],
    }));
    return dir;
  };
  const del = () => request(app()).delete('/data/concerts/media/1').set(...authHeader({ id: 'user-1' }));

  it('takes the scrubbed copies share links were served out of cache/public too', async () => {
    // THO-894 review: a scrubbed video is as big as the video, and with its
    // row gone no route can reach it again.
    const dir = await seedPhoto(gojira);
    const publicDir = join(root, 'cache', 'public');
    await mkdir(publicDir, { recursive: true });
    for (const name of ['deadbeef01.jpg', 'deadbeef01.jpg.stamp', 'web-deadbeef01.mp4.clean', 'other02.jpg']) {
      await writeFile(join(publicDir, name), 'x');
    }
    prisma.concertMedia.findUnique = vi.fn(async () => ({ ...photoIn(1, gojira), sha256: 'deadbeef01' }));
    prisma.concertMedia.delete = vi.fn(async () => ({ id: 1 }));

    await del().expect(200);
    expect(await readdir(dir)).not.toContain('IMG_1.jpg');
    expect(await readdir(publicDir)).toEqual(['other02.jpg']);
  });

  it('takes a video\'s web rendition and the rendition service\'s failure marker with it', async () => {
    // Both live in the show folder, inside the archive that syncs offsite, and
    // both used to stay there for good after their video was gone.
    const dir = join(root, 'archive', gojira);
    await mkdir(join(dir, '.web'), { recursive: true });
    await writeFile(join(dir, 'VID_1.mp4'), 'clip');
    await writeFile(join(dir, '.web', 'VID_1.mp4.mp4'), 'rendition');
    await writeFile(join(dir, '.web', 'VID_1.mp4.mp4.failed'), 'an earlier attempt\n');
    prisma.concertMedia.findUnique = vi.fn(async () => ({
      ...photoIn(1, gojira), filename: 'VID_1.mp4', kind: 'VIDEO', rel_path: `${gojira}/VID_1.mp4`,
    }));
    prisma.concertMedia.delete = vi.fn(async () => ({ id: 1 }));

    await del().expect(200);

    expect(await readdir(join(dir, '.web'))).toEqual([]);
    expect(await readdir(dir)).not.toContain('VID_1.mp4');
  });

  it('clears a video\'s clip cache along with it, moment not yet cut and all', async () => {
    // The cascade takes the MediaShareLink row on its own; nothing but this
    // clears cache/clips. Left there, the rendition service finds the source
    // gone, fails on it, and only sweeps the request on its own expiry.
    const dir = join(root, 'archive', gojira);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'VID_1.mp4'), 'clip');
    await mkdir(clipCacheRoot(), { recursive: true });
    await writeFile(clipFiles(9).request, '{}');
    await writeFile(clipFiles(10).output, 'mp4');
    prisma.concertMedia.findUnique = vi.fn(async () => ({
      ...photoIn(1, gojira), filename: 'VID_1.mp4', kind: 'VIDEO', rel_path: `${gojira}/VID_1.mp4`,
    }));
    prisma.concertMedia.delete = vi.fn(async () => ({ id: 1 }));
    prisma.mediaShareLink.findMany = vi.fn(async () => [
      { id: 9, start_ms: 1000, end_ms: null }, { id: 10, start_ms: null, end_ms: 5000 },
    ]);

    await del().expect(200);

    expect(await readdir(clipCacheRoot())).toEqual([]);
  });

  it('leaves the clip cache alone for a share of the whole file', async () => {
    // isClip is false for these — a share of the whole file has no cut of its
    // own in cache/clips to remove, so its link id must not reach removeClip.
    await seedPhoto(gojira);
    await mkdir(clipCacheRoot(), { recursive: true });
    await writeFile(clipFiles(11).output, 'unrelated, must survive');
    prisma.concertMedia.findUnique = vi.fn(async () => photoIn(1, gojira));
    prisma.concertMedia.delete = vi.fn(async () => ({ id: 1 }));
    prisma.mediaShareLink.findMany = vi.fn(async () => [{ id: 11, start_ms: null, end_ms: null }]);

    await del().expect(200);

    expect(await readdir(clipCacheRoot())).toEqual(['11.mp4']);
  });

  it('keeps the row, and answers 500, when the file will not go', async () => {
    // A non-empty directory where the photograph should be: unlink refuses it.
    const dir = join(root, 'archive', gojira);
    await mkdir(join(dir, 'IMG_1.jpg', 'inside'), { recursive: true });
    prisma.concertMedia.findUnique = vi.fn(async () => photoIn(1, gojira));
    prisma.concertMedia.delete = vi.fn(async () => ({ id: 1 }));
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await del().expect(500);
    } finally {
      quiet.mockRestore();
    }
    expect(prisma.concertMedia.delete).not.toHaveBeenCalled();
  });

  it('waits on the lock of the show the file is in', async () => {
    // The lock the upload route and PATCH take. Without it a delete could land
    // in the middle of a tag moving this same file.
    await seedPhoto(gojira);
    prisma.concertMedia.findUnique = vi.fn(async () => photoIn(1, gojira));
    prisma.concertMedia.delete = vi.fn(async () => ({ id: 1 }));

    const release = await acquire('attendance:1');
    let pending;
    try {
      pending = del().then((r) => r);
      await vi.waitFor(() => expect(prisma.concertMedia.findUnique).toHaveBeenCalledTimes(1));
      await sleep(30);
      expect(prisma.concertMedia.findUnique).toHaveBeenCalledTimes(1);
      expect(await readdir(join(root, 'archive', gojira))).toContain('IMG_1.jpg');
    } finally {
      release();
    }

    expect((await pending).status).toBe(200);
    expect(prisma.concertMedia.delete).toHaveBeenCalled();
  });

  it('deletes the file from the show a tag moved it to while it waited', async () => {
    // Read in one show, found under the lock to be in another. Working from
    // the first read unlinked a path that was already empty, cleaned the old
    // show's sidecar and deleted the row, leaving the photograph and its
    // entry in the new show with nothing in the index pointing at either.
    const dir = await seedPhoto(alcest);
    const reads = [photoIn(1, gojira), photoIn(2, alcest)];
    let n = 0;
    prisma.concertMedia.findUnique = vi.fn(async () => reads[Math.min(n++, reads.length - 1)]);
    prisma.concertMedia.delete = vi.fn(async () => ({ id: 1 }));

    await del().expect(200);

    expect(await readdir(dir)).not.toContain('IMG_1.jpg');
    const sidecar = JSON.parse(await readFile(join(dir, 'concert-media.json'), 'utf8'));
    expect(sidecar.files).toEqual([]);
    expect(prisma.concertMedia.delete).toHaveBeenCalled();
    expect(await isFree(1)).toBe(true);
    expect(await isFree(2)).toBe(true);
  });

  it('answers 404 when the file has gone by the time the lock is held', async () => {
    let n = 0;
    prisma.concertMedia.findUnique = vi.fn(async () => (n++ === 0 ? photoIn(1, gojira) : null));
    prisma.concertMedia.delete = vi.fn(async () => ({ id: 1 }));

    await del().expect(404);
    expect(prisma.concertMedia.delete).not.toHaveBeenCalled();
  });
});

describe('DELETE /media', () => {
  // Many files at once, for the grid's multi-select, across two shows so that
  // a request spanning shows is the ordinary case rather than the edge.
  const gojira = 'user-1/2026-06-12 Oslo - Gojira';
  const alcest = 'user-1/2026-06-13 Oslo - Alcest';
  const abs = (rel) => join(root, 'archive', rel);
  const mediaRow = (id, attendanceId, folderRel, filename, over = {}) => ({
    id, attendance_id: attendanceId, filename, kind: 'PHOTO', rel_path: `${folderRel}/${filename}`,
    attendance_rel: { wishlist_rel: { user_id: 'user-1' } }, ...over,
  });
  const table = () => [
    mediaRow(1, 1, gojira, 'IMG_1.jpg'),
    mediaRow(2, 1, gojira, 'IMG_2.jpg'),
    mediaRow(3, 2, alcest, 'IMG_3.jpg'),
  ];
  const seed = async (folderRel, names) => {
    await mkdir(abs(folderRel), { recursive: true });
    for (const name of names) await writeFile(join(abs(folderRel), name), name);
    await writeFile(join(abs(folderRel), 'concert-media.json'), JSON.stringify({
      version: 1, concert_id: 1, user_id: 'user-1', concert: {},
      files: names.map((name) => ({ name, kind: 'PHOTO' })),
    }));
  };
  const listed = async (folderRel) => JSON.parse(
    await readFile(join(abs(folderRel), 'concert-media.json'), 'utf8'),
  ).files.map((f) => f.name);
  const photosIn = async (folderRel) => (await readdir(abs(folderRel))).filter((n) => n.endsWith('.jpg'));

  beforeEach(async () => {
    await seed(gojira, ['IMG_1.jpg', 'IMG_2.jpg']);
    await seed(alcest, ['IMG_3.jpg']);
    prisma.concertMedia.findMany = vi.fn(async ({ where }) => table().filter((r) => where.id.in.includes(r.id)));
    prisma.concertMedia.deleteMany = vi.fn(async ({ where }) => ({ count: where.id.in.length }));
  });

  const remove = (body) => request(app())
    .delete('/data/concerts/media')
    .set(...authHeader({ id: 'user-1', role: 'USER' }))
    .send(body);

  it('removes every file asked for from the archive, the sidecars and the index', async () => {
    const res = await remove({ ids: [1, 3] }).expect(200);

    expect(res.body.data).toEqual({ deleted: [1, 3], failed: [] });
    expect(prisma.concertMedia.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [1, 3] } } });
    expect(await photosIn(gojira)).toEqual(['IMG_2.jpg']);
    expect(await photosIn(alcest)).toEqual([]);
    expect(await listed(gojira)).toEqual(['IMG_2.jpg']);
    expect(await listed(alcest)).toEqual([]);
  });

  it('refuses a caller who is not signed in', async () => {
    await request(app()).delete('/data/concerts/media').send({ ids: [1] }).expect(401);
  });

  it('changes nothing when one of the ids does not exist', async () => {
    await remove({ ids: [1, 99] }).expect(404);

    expect(prisma.concertMedia.deleteMany).not.toHaveBeenCalled();
    expect(await photosIn(gojira)).toEqual(['IMG_1.jpg', 'IMG_2.jpg']);
  });

  it('changes nothing when one of the files is someone else\'s', async () => {
    prisma.concertMedia.findMany = vi.fn(async () => [
      mediaRow(1, 1, gojira, 'IMG_1.jpg'),
      mediaRow(3, 2, alcest, 'IMG_3.jpg', { attendance_rel: { wishlist_rel: { user_id: 'someone-else' } } }),
    ]);

    const res = await remove({ ids: [1, 3] }).expect(404);
    expect(res.body).toEqual({ success: false, error: 'Some media not found' });

    expect(prisma.concertMedia.deleteMany).not.toHaveBeenCalled();
    expect(await photosIn(gojira)).toEqual(['IMG_1.jpg', 'IMG_2.jpg']);
    expect(await photosIn(alcest)).toEqual(['IMG_3.jpg']);
  });

  it('clears the clip cache of every video actually removed, and none that were not', async () => {
    // The DB cascades a MediaShareLink row with its ConcertMedia row on its
    // own; nothing but this clears cache/clips. VID_4 goes; VID_5's file
    // refuses to unlink, so its row — and its clip — must stay exactly as
    // they were.
    await writeFile(join(abs(gojira), 'VID_4.mp4'), 'clip');
    await mkdir(join(abs(alcest), 'VID_5.mp4', 'inside'), { recursive: true });
    const videos = [
      mediaRow(4, 1, gojira, 'VID_4.mp4', { kind: 'VIDEO' }),
      mediaRow(5, 2, alcest, 'VID_5.mp4', { kind: 'VIDEO' }),
    ];
    prisma.concertMedia.findMany = vi.fn(async ({ where }) => [...table(), ...videos]
      .filter((r) => where.id.in.includes(r.id)));
    await mkdir(clipCacheRoot(), { recursive: true });
    await writeFile(clipFiles(20).output, 'mp4');
    await writeFile(clipFiles(21).output, 'mp4');
    prisma.mediaShareLink.findMany = vi.fn(async ({ where }) => [
      { id: 20, media_id: 4, start_ms: 1000, end_ms: null },
      { id: 21, media_id: 5, start_ms: 2000, end_ms: null },
    ].filter((l) => where.media_id.in.includes(l.media_id)));
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});

    let res;
    try {
      res = await remove({ ids: [4, 5] }).expect(200);
    } finally {
      quiet.mockRestore();
    }

    expect(res.body.data.deleted).toEqual([4]);
    expect(res.body.data.failed).toEqual([{ id: 5, error: expect.any(String) }]);
    expect(await readdir(clipCacheRoot())).toEqual(['21.mp4']);
  });

  it('keeps the row of a file it could not remove, names it, and deletes the rest', async () => {
    // A non-empty directory where IMG_4.jpg should be: unlink refuses it.
    await mkdir(join(abs(gojira), 'IMG_4.jpg', 'inside'), { recursive: true });
    const stubborn = mediaRow(4, 1, gojira, 'IMG_4.jpg');
    prisma.concertMedia.findMany = vi.fn(async ({ where }) => [...table(), stubborn]
      .filter((r) => where.id.in.includes(r.id)));
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});

    let res;
    try {
      res = await remove({ ids: [4, 1] }).expect(200);
    } finally {
      quiet.mockRestore();
    }

    expect(res.body.data.deleted).toEqual([1]);
    expect(res.body.data.failed).toEqual([{ id: 4, error: expect.stringMatching(/could not remove/i) }]);
    expect(prisma.concertMedia.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [1] } } });
  });

  it('deletes no row at all when no file could be removed', async () => {
    await mkdir(join(abs(gojira), 'IMG_4.jpg', 'inside'), { recursive: true });
    prisma.concertMedia.findMany = vi.fn(async () => [mediaRow(4, 1, gojira, 'IMG_4.jpg')]);
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});

    let res;
    try {
      res = await remove({ ids: [4] }).expect(200);
    } finally {
      quiet.mockRestore();
    }

    expect(res.body.data).toMatchObject({ deleted: [], failed: [{ id: 4 }] });
    expect(prisma.concertMedia.deleteMany).not.toHaveBeenCalled();
  });

  it('treats a repeated id as one file, not a missing one', async () => {
    const res = await remove({ ids: [1, 1] }).expect(200);
    expect(res.body.data.deleted).toEqual([1]);
  });

  it('refuses anything but a list of one to two hundred ids', async () => {
    await remove({}).expect(400);
    await remove({ ids: [] }).expect(400);
    await remove({ ids: ['one'] }).expect(400);
    await remove({ ids: Array.from({ length: 201 }, (_, i) => i + 1) }).expect(400);
    expect(prisma.concertMedia.findMany).not.toHaveBeenCalled();

    // Two hundred is the chunk the client sends, and gets past validation to
    // the lookup, which here finds most of them missing.
    await remove({ ids: Array.from({ length: 200 }, (_, i) => i + 1) }).expect(404);
  });

  it('waits on every show it deletes from, taking them in ascending order', async () => {
    const release = await acquire('attendance:2');
    let pending;
    try {
      pending = remove({ ids: [3, 1] }).then((r) => r);
      await vi.waitFor(() => expect(prisma.concertMedia.findMany).toHaveBeenCalledTimes(1));
      await sleep(30);
      // Holding show 1 and waiting on show 2, with nothing removed yet.
      expect(prisma.concertMedia.findMany).toHaveBeenCalledTimes(1);
      expect(await isFree(1)).toBe(false);
      expect(await photosIn(gojira)).toEqual(['IMG_1.jpg', 'IMG_2.jpg']);
    } finally {
      release();
    }

    const res = await pending;
    expect(res.status).toBe(200);
    // In the order they were asked for.
    expect(res.body.data.deleted).toEqual([3, 1]);
    expect(await isFree(1)).toBe(true);
    expect(await isFree(2)).toBe(true);
  });

  it('changes nothing when one of the files goes while it waits for the locks', async () => {
    // IMG_3 is deleted by someone else between the first read and the one
    // made under the locks.
    let reads = 0;
    prisma.concertMedia.findMany = vi.fn(async ({ where }) => {
      reads += 1;
      return table().filter((r) => where.id.in.includes(r.id) && (reads === 1 || r.id !== 3));
    });

    await remove({ ids: [1, 3] }).expect(404);

    expect(prisma.concertMedia.deleteMany).not.toHaveBeenCalled();
    expect(await photosIn(gojira)).toEqual(['IMG_1.jpg', 'IMG_2.jpg']);
  });
});

describe('GET /media/:id/file', () => {
  const uploadOne = async () => {
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(201);
    prisma.concertMedia.findUnique = vi.fn(async () => ({
      id: 1, kind: 'PHOTO', sha256: 'h1', filename: 'IMG_1.jpg',
      rel_path: 'user-1/2026-06-12 Oslo - Gojira/IMG_1.jpg',
      attendance_rel: { wishlist_rel: { user_id: 'user-1' } },
    }));
  };

  it('serves the bytes to a request carrying a valid token and no header', async () => {
    // No Authorization header anywhere in this test, on purpose. That is the
    // whole reason the token exists.
    await uploadOne();
    const t = signMediaToken({ mediaId: 1, userId: 'user-1', copy: 'file' });
    const res = await request(app()).get(`/data/concerts/media/1/file?t=${t}`).expect(200);
    expect(res.headers['content-type']).toMatch(/image\/jpeg/);
  });

  it('refuses a request with no token', async () => {
    await uploadOne();
    await request(app()).get('/data/concerts/media/1/file').expect(401);
  });

  it('refuses a token minted for a different file', async () => {
    await uploadOne();
    const t = signMediaToken({ mediaId: 999, userId: 'user-1', copy: 'file' });
    await request(app()).get(`/data/concerts/media/1/file?t=${t}`).expect(401);
  });

  it('refuses a thumbnail token on /file', async () => {
    // One token used to go on all four URLs, so the thumbnail a tile shows
    // opened the archive master here (THO-1100).
    await uploadOne();
    const t = signMediaToken({ mediaId: 1, userId: 'user-1', copy: 'thumb' });
    await request(app()).get(`/data/concerts/media/1/file?t=${t}`).expect(401);
  });

  it('refuses a token whose user no longer owns the file', async () => {
    await uploadOne();
    const t = signMediaToken({ mediaId: 1, userId: 'someone-else', copy: 'file' });
    // 404 as for a row that is gone: that the file exists, under another
    // owner now, is not the token holder's to learn.
    await request(app()).get(`/data/concerts/media/1/file?t=${t}`).expect(404);
  });

  it('answers a range request with a partial body, so video can seek', async () => {
    await uploadOne();
    const t = signMediaToken({ mediaId: 1, userId: 'user-1', copy: 'file' });
    const res = await request(app())
      .get(`/data/concerts/media/1/file?t=${t}`)
      .set('Range', 'bytes=0-9')
      .expect(206);
    expect(res.headers['content-range']).toMatch(/^bytes 0-9\//);
  });

  it('tells the browser to save the file, under its own name, when asked to download it', async () => {
    // The app is on another origin, where <a download> is ignored, so a plain
    // link to /file navigated the app away to the photograph.
    await uploadOne();
    const t = signMediaToken({ mediaId: 1, userId: 'user-1', copy: 'file' });
    const res = await request(app()).get(`/data/concerts/media/1/file?t=${t}&download=1`).expect(200);
    // content-disposition 2.x (express 5.2+) drops the quotes around a plain-token filename; 1.x always quoted it. Accept both.
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="?IMG_1\.jpg"?$/);
    expect(res.headers['content-type']).toMatch(/image\/jpeg/);
  });

  it('serves the file inline otherwise', async () => {
    await uploadOne();
    const t = signMediaToken({ mediaId: 1, userId: 'user-1', copy: 'file' });
    const res = await request(app()).get(`/data/concerts/media/1/file?t=${t}`).expect(200);
    expect(res.headers['content-disposition']).toBeUndefined();
  });

  it('downloads only the master: the viewing copies ignore the flag', async () => {
    await uploadOne();
    const t = signMediaToken({ mediaId: 1, userId: 'user-1', copy: 'play' });
    const res = await request(app()).get(`/data/concerts/media/1/play?t=${t}&download=1`).expect(200);
    expect(res.headers['content-disposition']).toBeUndefined();
  });
});

describe('a byte route answering 404', () => {
  it('does not tell the browser to cache the miss for a year', async () => {
    // Cache-Control was set before res.sendFile, so it was still on the
    // response when the ENOENT callback answered 404. The share dropping or
    // remounting late after a container restart made every tile the user
    // looked at 404 — and immutable for twelve months, so they stayed broken
    // after the share came back. Only a hard reload could fix it.
    prisma.concertMedia.findUnique = vi.fn(async () => ({
      id: 5, rel_path: 'user-1/show/gone.jpg', kind: 'PHOTO', sha256: 'h5',
      attendance_rel: { wishlist_rel: { user_id: 'user-1' } },
    }));

    const token = signMediaToken({ mediaId: 5, userId: 'user-1', copy: 'file' });
    const res = await request(app())
      .get(`/data/concerts/media/5/file?t=${encodeURIComponent(token)}`)
      .expect(404);

    expect(res.headers['cache-control'] ?? '').not.toMatch(/immutable/);
  });
});

describe('GET /media/:id/play', () => {
  // The archive holds phone originals and they are not viewing copies: one
  // night's clips measured 43 Mbit/s of 4K HEVC, a gigabyte for three and a
  // half minutes, which no browser streams over a home connection and which
  // Firefox cannot decode at all. A rendition service writes `.web/<name>.mp4`
  // beside the original, and existence is the entire record of it — no column,
  // no sidecar entry, nothing that can fall out of step.
  const uploadClip = async () => {
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .attach('files', Buffer.from('original bytes'), 'VID_1.mp4')
      .expect(201);
    prisma.concertMedia.findUnique = vi.fn(async () => ({
      id: 1, kind: 'VIDEO', sha256: 'h1', filename: 'VID_1.mp4',
      rel_path: 'user-1/2026-06-12 Oslo - Gojira/VID_1.mp4',
      attendance_rel: { wishlist_rel: { user_id: 'user-1' } },
    }));
    return join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
  };

  const tok = (copy) => signMediaToken({ mediaId: 1, userId: 'user-1', copy });

  it('serves the original when no rendition has been made yet', async () => {
    // Which is what happened before renditions existed at all. A missing one is
    // an ordinary state, not a failure.
    await uploadClip();
    const res = await bytesOf(request(app()).get(`/data/concerts/media/1/play?t=${tok('play')}`)).expect(200);
    expect(res.body).toBe('original bytes');
  });

  it('serves the rendition once one is there', async () => {
    const dir = await uploadClip();
    await mkdir(join(dir, '.web'), { recursive: true });
    await writeFile(join(dir, '.web', 'VID_1.mp4.mp4'), 'rendition bytes');

    const res = await bytesOf(request(app()).get(`/data/concerts/media/1/play?t=${tok('play')}`)).expect(200);
    expect(res.body).toBe('rendition bytes');
    // Not mime-types' application/mp4, which a browser tab opened straight on
    // a share link can offer as a download instead of playing.
    expect(res.headers['content-type']).toMatch(/^video\/mp4/);
  });

  it('leaves /file on the archive master, so a download is never the rendition', async () => {
    // The whole premise of the archive is that the original is what is kept.
    const dir = await uploadClip();
    await mkdir(join(dir, '.web'), { recursive: true });
    await writeFile(join(dir, '.web', 'VID_1.mp4.mp4'), 'rendition bytes');

    const res = await bytesOf(request(app()).get(`/data/concerts/media/1/file?t=${tok('file')}`)).expect(200);
    expect(res.body).toBe('original bytes');
  });

  it('does not let the browser keep the original for a year', async () => {
    // /play answers from the same URL before and after the service reaches a
    // clip, so an immutable original would hide the rendition behind a cache
    // entry nothing can invalidate.
    await uploadClip();
    const res = await request(app()).get(`/data/concerts/media/1/play?t=${tok('play')}`).expect(200);
    expect(res.headers['cache-control']).toBe('private, max-age=300');
  });

  it('marks a rendition immutable, there being nothing left to supersede it', async () => {
    const dir = await uploadClip();
    await mkdir(join(dir, '.web'), { recursive: true });
    await writeFile(join(dir, '.web', 'VID_1.mp4.mp4'), 'rendition bytes');

    const res = await request(app()).get(`/data/concerts/media/1/play?t=${tok('play')}`).expect(200);
    expect(res.headers['cache-control']).toMatch(/immutable/);
  });

  it('never looks for a rendition of a photograph', async () => {
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(201);
    prisma.concertMedia.findUnique = vi.fn(async () => ({
      id: 1, kind: 'PHOTO', sha256: 'h1', filename: 'IMG_1.jpg',
      rel_path: 'user-1/2026-06-12 Oslo - Gojira/IMG_1.jpg',
      attendance_rel: { wishlist_rel: { user_id: 'user-1' } },
    }));

    const res = await request(app()).get(`/data/concerts/media/1/play?t=${tok('play')}`).expect(200);
    expect(res.headers['content-type']).toMatch(/image\/jpeg/);
    // And it is cached as hard as /file is: a photograph has no better copy
    // coming.
    expect(res.headers['cache-control']).toMatch(/immutable/);
  });

  it('carries its own auth and refuses a token for another file', async () => {
    await uploadClip();
    const t = signMediaToken({ mediaId: 999, userId: 'user-1', copy: 'play' });
    await request(app()).get(`/data/concerts/media/1/play?t=${t}`).expect(401);
  });
});

describe('GET /media/:id/thumb', () => {
  it('generates the thumbnail on a cache miss rather than 404ing', async () => {
    // The cache directory is safe to delete at any time precisely because of
    // this. It is also what lets the upload skip thumbnails on failure.
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(201);

    const created = prisma.concertMedia.create.mock.calls[0][0].data;
    prisma.concertMedia.findUnique = vi.fn(async () => ({
      id: 1, kind: 'PHOTO', sha256: created.sha256, filename: 'IMG_1.jpg',
      rel_path: created.rel_path,
      attendance_rel: { wishlist_rel: { user_id: 'user-1' } },
    }));

    const t = signMediaToken({ mediaId: 1, userId: 'user-1', copy: 'thumb' });
    const res = await request(app()).get(`/data/concerts/media/1/thumb?t=${t}`).expect(200);
    expect(res.headers['content-type']).toMatch(/image\/webp/);
    // The owner's thumbnails stay cached for good; only an album link's are
    // revalidated (#52), because only those can be taken back.
    expect(res.headers['cache-control']).toBe('private, max-age=31536000, immutable');
  });

  it('serves the stored poster for a video, even though it lives under a dot-directory', async () => {
    // Posters live at <show>/.posters/<name>.webp. `send` refuses dotfiles by
    // default, so this is the case that shipped broken: every video tile was
    // a permanent placeholder even with a poster sitting right there on disk.
    const poster = await (await import('sharp')).default(
      { create: { width: 1920, height: 1080, channels: 3, background: '#222' } }).jpeg().toBuffer();

    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .attach('files', Buffer.from('fake mp4'), { filename: 'VID_1.mp4', contentType: 'video/mp4' })
      .attach('posters', poster, { filename: 'VID_1.mp4.webp', contentType: 'image/webp' })
      .expect(201);

    const created = prisma.concertMedia.create.mock.calls[0][0].data;
    prisma.concertMedia.findUnique = vi.fn(async () => ({
      id: 1, kind: 'VIDEO', sha256: created.sha256, filename: 'VID_1.mp4',
      rel_path: created.rel_path,
      attendance_rel: { wishlist_rel: { user_id: 'user-1' } },
    }));

    const t = signMediaToken({ mediaId: 1, userId: 'user-1', copy: 'thumb' });
    const res = await request(app()).get(`/data/concerts/media/1/thumb?t=${t}`).expect(200);
    expect(res.headers['content-type']).toMatch(/image\/webp/);
  });

  it('answers 404 for a video whose poster extraction failed in the browser', async () => {
    await request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .field('band_id', '92')
      .attach('files', Buffer.from('fake mp4'), { filename: 'VID_1.mp4', contentType: 'video/mp4' })
      .expect(201);

    const created = prisma.concertMedia.create.mock.calls[0][0].data;
    prisma.concertMedia.findUnique = vi.fn(async () => ({
      id: 1, kind: 'VIDEO', sha256: created.sha256, filename: 'VID_1.mp4',
      rel_path: created.rel_path,
      attendance_rel: { wishlist_rel: { user_id: 'user-1' } },
    }));

    const t = signMediaToken({ mediaId: 1, userId: 'user-1', copy: 'thumb' });
    await request(app()).get(`/data/concerts/media/1/thumb?t=${t}`).expect(404);
  });

  it('does not answer 404 for a row whose path escapes the archive', async () => {
    // A no-poster video and an archive-escape refusal must never look the
    // same to the client: one is an expected placeholder, the other is the
    // single most important thing this route can detect. Both threw from
    // inside the same try before this was fixed, and both came back 404.
    prisma.concertMedia.findUnique = vi.fn(async () => ({
      id: 1, kind: 'PHOTO', sha256: 'h1', filename: 'passwd',
      rel_path: '../../../../../../etc/passwd',
      attendance_rel: { wishlist_rel: { user_id: 'user-1' } },
    }));

    const t = signMediaToken({ mediaId: 1, userId: 'user-1', copy: 'thumb' });
    const res = await request(app()).get(`/data/concerts/media/1/thumb?t=${t}`);
    expect(res.status).not.toBe(404);
  });
});

describe('GET /media/:id/view', () => {
  // What the lightbox shows. A phone original is 12 to 50 megapixels and
  // several megabytes: most of a second per photograph over a home uplink, for
  // detail no screen shows at once.
  const dir = () => join(root, 'archive', 'user-1', 'show');
  const tok = (copy) => signMediaToken({ mediaId: 1, userId: 'user-1', copy });
  const point = (row) => {
    prisma.concertMedia.findUnique = vi.fn(async () => ({
      id: 1, attendance_rel: { wishlist_rel: { user_id: 'user-1' } }, ...row,
    }));
  };
  // The body as bytes whatever its type: a video is not text to superagent.
  const bodyOf = (req) => req.buffer(true).parse((res, done) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => done(null, Buffer.concat(chunks)));
  });

  it('serves a photograph at screen size, as webp, cached like a thumbnail', async () => {
    const sharp = (await import('sharp')).default;
    await mkdir(dir(), { recursive: true });
    await sharp({ create: { width: 4000, height: 3000, channels: 3, background: '#334155' } })
      .jpeg().toFile(join(dir(), 'IMG_1.jpg'));
    point({ kind: 'PHOTO', sha256: 'big1', filename: 'IMG_1.jpg', rel_path: 'user-1/show/IMG_1.jpg' });

    const res = await bodyOf(request(app()).get(`/data/concerts/media/1/view?t=${tok('view')}`)).expect(200);

    expect(res.headers['content-type']).toMatch(/image\/webp/);
    const { width, height } = await sharp(res.body).metadata();
    expect([width, height]).toEqual([2048, 1536]);
    // Keyed by the photograph's checksum, so nothing can make it stale.
    expect(res.headers['cache-control']).toMatch(/immutable/);
  });

  it('answers a video with exactly what /play answers', async () => {
    await mkdir(join(dir(), '.web'), { recursive: true });
    await writeFile(join(dir(), 'VID_1.mp4'), 'original bytes');
    point({ kind: 'VIDEO', sha256: 'v1', filename: 'VID_1.mp4', rel_path: 'user-1/show/VID_1.mp4' });

    const before = await bodyOf(request(app()).get(`/data/concerts/media/1/view?t=${tok('view')}`)).expect(200);
    expect(before.body.toString()).toBe('original bytes');
    // /play's short cache for an original, so the rendition can take over the
    // URL when it arrives.
    expect(before.headers['cache-control']).toBe('private, max-age=300');

    await writeFile(join(dir(), '.web', 'VID_1.mp4.mp4'), 'rendition bytes');
    const after = await bodyOf(request(app()).get(`/data/concerts/media/1/view?t=${tok('view')}`)).expect(200);
    expect(after.body.toString()).toBe('rendition bytes');
    expect(after.headers['cache-control']).toMatch(/immutable/);
  });

  it('answers 404 for a photograph whose original is gone, and does not cache the miss', async () => {
    point({ kind: 'PHOTO', sha256: 'gone1', filename: 'gone.jpg', rel_path: 'user-1/show/gone.jpg' });

    const res = await request(app()).get(`/data/concerts/media/1/view?t=${tok('view')}`).expect(404);

    expect(res.headers['cache-control'] ?? '').not.toMatch(/immutable/);
  });

  it('carries its own auth and refuses a token for another file', async () => {
    point({ kind: 'PHOTO', sha256: 'h1', filename: 'a.jpg', rel_path: 'user-1/show/a.jpg' });
    const t = signMediaToken({ mediaId: 999, userId: 'user-1', copy: 'view' });
    await request(app()).get(`/data/concerts/media/1/view?t=${t}`).expect(401);
  });

  it('is handed out with every file in a listing', async () => {
    prisma.concertMedia.findMany = vi.fn(async () => [
      { id: 7, attendance_id: 1, band_id: null, filename: 'a.jpg', kind: 'PHOTO', sha256: 'h7' },
    ]);

    const res = await request(app())
      .get('/data/concerts/attendances/1/media')
      .set(...authHeader({ id: 'user-1' }))
      .expect(200);

    expect(res.body.data.files[0].view)
      .toMatch(/^https:\/\/api\.example\.com\/data\/concerts\/media\/7\/view\?t=/);
  });
});

describe('the byte routes under conditions the archive really meets', () => {
  const point = (row) => {
    prisma.concertMedia.findUnique = vi.fn(async () => ({
      id: 1, attendance_rel: { wishlist_rel: { user_id: 'user-1' } }, ...row,
    }));
  };
  const tok = (copy) => signMediaToken({ mediaId: 1, userId: 'user-1', copy });

  it('survives a client that hangs up in the middle of a download', async () => {
    // This crashed the whole API before the headersSent guard. send reports a
    // hang-up as "Request aborted" through the sendFile callback, which fires
    // after the headers are already on the wire; answering it with fail()
    // threw ERR_HTTP_HEADERS_SENT from inside send's own callback, where no
    // try/catch is left to see it, and index.js meets uncaughtException with
    // process.exit(1). Closing a tab during playback was enough to do it.
    // The body has to be bigger than one chunk or the abort lands after the
    // response has already finished and nothing is exercised.
    const dir = join(root, 'archive', 'user-1', 'show');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'big.bin'), Buffer.alloc(6 * 1024 * 1024, 7));
    point({ kind: 'PHOTO', sha256: 'h1', filename: 'big.bin', rel_path: 'user-1/show/big.bin' });

    const uncaught = [];
    const onUncaught = (e) => uncaught.push(e);
    process.on('uncaughtException', onUncaught);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const http = await import('node:http');
    const server = app().listen(0);
    const { port } = server.address();
    await new Promise((resolve) => {
      const req = http.get({ port, path: `/data/concerts/media/1/file?t=${tok('file')}` }, (res) => {
        res.once('data', () => { req.destroy(); resolve(); });
      });
      req.on('error', () => resolve());
    });
    await new Promise((r) => { setTimeout(r, 300); });
    process.off('uncaughtException', onUncaught);
    server.close();
    vi.restoreAllMocks();

    expect(uncaught.map((e) => e.code)).toEqual([]);
  });

  it('serves a file even when the archive sits under a hidden directory', async () => {
    // send tests every segment of the absolute path for a leading dot when no
    // `root` option is given, so one hidden directory anywhere in MEDIA_ROOT
    // used to 404 every download in the archive — not just the posters this
    // was first noticed on. resolveArchivePath has already confined the path
    // by then, so the check guards nothing and only breaks such a deploy.
    const dotted = join(root, '.appdata');
    process.env.MEDIA_ROOT = dotted;
    const dir = join(dotted, 'archive', 'user-1', 'show');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'a.jpg'), jpeg());
    point({ kind: 'PHOTO', sha256: 'h1', filename: 'a.jpg', rel_path: 'user-1/show/a.jpg' });

    const res = await request(app()).get(`/data/concerts/media/1/file?t=${tok('file')}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/image\/jpeg/);
  });

  it('calls a photo whose original has gone missing a 404, like the file route does', async () => {
    // An original that is not there is ordinary archive drift, not a fault.
    // sharp answers it with "Input file is missing: <absolute path>", which
    // carries no ENOENT code, so it used to reach the outer catch as a 500 —
    // logging noise in production and the container's real path in the
    // response anywhere else.
    point({ kind: 'PHOTO', sha256: 'h1', filename: 'gone.jpg', rel_path: 'user-1/show/gone.jpg' });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await request(app()).get(`/data/concerts/media/1/thumb?t=${tok('thumb')}`);

    expect(res.status).toBe(404);
    expect(res.text).toBe('');
    expect(errSpy).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it('refuses an id that is not written the way the router writes it', async () => {
    point({ kind: 'PHOTO', sha256: 'h1', filename: 'a.jpg', rel_path: 'user-1/show/a.jpg' });
    await request(app()).get(`/data/concerts/media/01/file?t=${tok('file')}`).expect(400);
  });
});

describe('an upload that collides with the archive\'s own bookkeeping', () => {
  it('will not let a file named concert-media.json land on the sidecar', async () => {
    // The client picks both the filename and MIME type, so the image extension
    // must come from the accepted MIME type. Otherwise a JPEG part named
    // concert-media.json could overwrite the sidecar that records the archive.
    const dir = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
    await request(app()).post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(201);
    prisma.concertMedia.findMany = vi.fn(async () => [{ filename: 'IMG_1.jpg' }]);

    await request(app()).post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .attach('files', jpeg(), { filename: 'concert-media.json', contentType: 'image/jpeg' })
      .expect(201);

    const stored = prisma.concertMedia.create.mock.calls.at(-1)[0].data;
    expect(stored.filename).toBe('concert-media.jpg');
    // The sidecar is still the sidecar, and still knows about both files.
    const sidecar = JSON.parse(await readFile(join(dir, 'concert-media.json'), 'utf8'));
    expect(sidecar.files.map((f) => f.name).sort())
      .toEqual(['IMG_1.jpg', 'concert-media.jpg']);
    // And the uploaded bytes are still a JPEG, at the name the row claims.
    const bytes = await readFile(join(dir, 'concert-media.jpg'));
    expect(bytes.slice(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
  });
});

describe('sharing one file by public link', () => {
  // A stateful stand-in for the MediaShareLink table: every behaviour here is
  // about what one call leaves behind for the next — the same link handed back
  // twice, a revoke that kills it, a reshare that mints a fresh one.
  let links;
  const owned = {
    id: 1, kind: 'PHOTO', sha256: 'h1', filename: 'IMG_1.jpg',
    rel_path: 'user-1/2026-06-12 Oslo - Gojira/IMG_1.jpg',
    attendance_rel: { wishlist_rel: { user_id: 'user-1' } },
  };
  const user = { id: 'user-1', role: 'USER' };

  beforeEach(() => {
    links = [];
    prisma.concertMedia.findUnique = vi.fn(async () => owned);
    prisma.mediaShareLink = {
      // Matches on the range as the real query does: `start_ms: null` in a
      // Prisma where is IS NULL, so a whole-file link and a moment never meet.
      findFirst: vi.fn(async ({ where }) => links
        .filter((l) => l.media_id === where.media_id && l.revoked_at === null
          && l.expires_at > where.expires_at.gt
          && l.start_ms === where.start_ms && l.end_ms === where.end_ms)
        .sort((a, b) => b.created_at - a.created_at)[0] ?? null),
      findMany: vi.fn(async ({ where }) => links
        .filter((l) => l.media_id === where.media_id && l.revoked_at === null)),
      create: vi.fn(async ({ data }) => {
        const link = {
          id: links.length + 1, created_at: new Date(), revoked_at: null, start_ms: null, end_ms: null, ...data,
        };
        links.push(link);
        return link;
      }),
      updateMany: vi.fn(async ({ where, data }) => {
        const hit = links.filter((l) => l.media_id === where.media_id && l.revoked_at === null);
        hit.forEach((l) => Object.assign(l, data));
        return { count: hit.length };
      }),
      findUnique: vi.fn(async ({ where }) => links.find((l) => l.token === where.token) ?? null),
    };
  });

  const share = (as = user) => request(app())
    .post('/data/concerts/media/1/share')
    .set(...authHeader(as));
  const revoke = (as = user) => request(app())
    .delete('/data/concerts/media/1/share')
    .set(...authHeader(as));
  const checkTho1368 = (range = {}, as = user) => request(app())
    .get('/data/concerts/media/1/share')
    .query(range)
    .set(...authHeader(as));
  const tokenOf = (res) => res.body.data.url.split('/').pop();

  describe('POST /media/:id/share', () => {
    it('refuses an unauthenticated caller', async () => {
      await request(app()).post('/data/concerts/media/1/share').expect(401);
    });

    it('refuses a file that belongs to someone else', async () => {
      const res = await share({ id: 'someone-else', role: 'USER' }).expect(404);
      expect(res.body).toEqual({ success: false, error: 'Media not found' });
      expect(prisma.mediaShareLink.create).not.toHaveBeenCalled();
    });

    it('answers 404 for a file that does not exist', async () => {
      prisma.concertMedia.findUnique = vi.fn(async () => null);
      await share().expect(404);
    });

    it('lets a plain user share their own file, with a link that lasts 12 hours', async () => {
      // Tagging and deleting are open to every signed-in user; only uploading
      // is admin-only. Sharing belongs with the former.
      const before = Date.now();
      const res = await share().expect(200);

      expect(res.body.data.url).toMatch(/^https:\/\/api\.example\.com\/data\/concerts\/media\/share\/[A-Za-z0-9_-]{32}$/);
      const ttl = new Date(res.body.data.expires_at).getTime() - before;
      expect(ttl).toBeGreaterThan(12 * 60 * 60 * 1000 - 5000);
      expect(ttl).toBeLessThanOrEqual(12 * 60 * 60 * 1000 + 5000);
    });

    it('hands back the same link while it is live, rather than minting a second', async () => {
      const first = await share().expect(200);
      const second = await share().expect(200);

      expect(second.body.data.url).toBe(first.body.data.url);
      expect(prisma.mediaShareLink.create).toHaveBeenCalledTimes(1);
    });

    it('mints a fresh link after the last one was revoked', async () => {
      const first = await share().expect(200);
      await revoke().expect(204);
      const second = await share().expect(200);

      expect(tokenOf(second)).not.toBe(tokenOf(first));
    });

    it('mints one link, not two, when two devices ask at the same moment', async () => {
      // Found-or-created in two steps, so two requests that both looked
      // before either had created each found nothing live and each minted a
      // link. A lookup that takes a moment, as a real one does, was enough.
      const find = prisma.mediaShareLink.findFirst;
      prisma.mediaShareLink.findFirst = vi.fn(async (args) => { await sleep(10); return find(args); });

      const [a, b] = await Promise.all([share(), share()]);

      expect([a.status, b.status]).toEqual([200, 200]);
      expect(prisma.mediaShareLink.create).toHaveBeenCalledTimes(1);
      expect(b.body.data.url).toBe(a.body.data.url);
    });
  });

  describe('GET /media/:id/share', () => {
    it('refuses an unauthenticated caller', async () => {
      await request(app()).get('/data/concerts/media/1/share').expect(401);
    });

    it('answers the same 404 for someone else\'s file and for one that does not exist', async () => {
      await share().expect(200);
      const theirs = await checkTho1368({}, { id: 'someone-else', role: 'USER' }).expect(404);
      prisma.concertMedia.findUnique = vi.fn(async () => null);
      const missing = await checkTho1368().expect(404);

      expect(theirs.body).toEqual({ success: false, error: 'Media not found' });
      expect(missing.body).toEqual(theirs.body);
    });

    it('refuses an id that is not a number', async () => {
      await request(app()).get('/data/concerts/media/abc/share').set(...authHeader(user)).expect(400);
      expect(prisma.concertMedia.findUnique).not.toHaveBeenCalled();
    });

    it('says none, and makes no link, for a file that was never shared', async () => {
      const res = await checkTho1368().expect(200);
      expect(res.body).toEqual({ success: true, data: { status: 'none' } });
      expect(prisma.mediaShareLink.create).not.toHaveBeenCalled();
    });

    it('hands back the live link Share made, in the same shape, without making another', async () => {
      const shared = await share().expect(200);
      const res = await checkTho1368().expect(200);
      expect(res.body).toEqual(shared.body);
      expect(prisma.mediaShareLink.create).toHaveBeenCalledTimes(1);
    });

    it('says none after a stop, and still makes no link', async () => {
      // The bug this route exists for: the lightbox polled with POST, which
      // answered a stopped link with a new live one.
      await share().expect(200);
      await revoke().expect(204);

      const res = await checkTho1368().expect(200);
      expect(res.body.data).toEqual({ status: 'none' });
      expect(prisma.mediaShareLink.create).toHaveBeenCalledTimes(1);
      expect(links.filter((l) => l.revoked_at === null)).toEqual([]);
    });

    it('says none once the link has expired', async () => {
      await share().expect(200);
      links[0].expires_at = new Date(Date.now() - 1000);

      const res = await checkTho1368().expect(200);
      expect(res.body.data).toEqual({ status: 'none' });
      expect(prisma.mediaShareLink.create).toHaveBeenCalledTimes(1);
    });

    it('is never cached, whether or not there is a link', async () => {
      expect((await checkTho1368().expect(200)).headers['cache-control']).toBe('private, no-store');
      await share().expect(200);
      expect((await checkTho1368().expect(200)).headers['cache-control']).toBe('private, no-store');
    });
  });

  describe('DELETE /media/:id/share', () => {
    it('refuses an unauthenticated caller', async () => {
      await request(app()).delete('/data/concerts/media/1/share').expect(401);
    });

    it('refuses a file that belongs to someone else, and revokes nothing', async () => {
      await share().expect(200);
      const res = await revoke({ id: 'someone-else', role: 'USER' }).expect(404);
      expect(res.body).toEqual({ success: false, error: 'Media not found' });
      expect(prisma.mediaShareLink.updateMany).not.toHaveBeenCalled();
    });

    it('is a quiet no-op when there is nothing live to revoke', async () => {
      await revoke().expect(204);
      await revoke().expect(204);
    });
  });

  describe('GET /media/share/:token', () => {
    const uploadPhoto = () => request(app())
      .post('/data/concerts/attendances/1/media')
      .set(...authHeader(admin))
      .attach('files', jpeg(), 'IMG_1.jpg')
      .expect(201);

    it('serves the photo to a request with no Authorization header at all', async () => {
      // The whole point: the recipient has no account.
      await uploadPhoto();
      const token = tokenOf(await share().expect(200));

      const res = await request(app()).get(`/data/concerts/media/share/${token}`).expect(200);
      expect(res.headers['content-type']).toMatch(/image\/jpeg/);
    });

    it('serves a video\'s web rendition rather than the archive master', async () => {
      // A browser pointed straight at the link has to be able to play it, and
      // a 4K HEVC original is exactly what Firefox cannot.
      await request(app())
        .post('/data/concerts/attendances/1/media')
        .set(...authHeader(admin))
        .attach('files', Buffer.from('original bytes'), 'VID_1.mp4')
        .expect(201);
      prisma.concertMedia.findUnique = vi.fn(async () => ({
        ...owned, kind: 'VIDEO', filename: 'VID_1.mp4',
        rel_path: 'user-1/2026-06-12 Oslo - Gojira/VID_1.mp4',
      }));
      const dir = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
      await mkdir(join(dir, '.web'), { recursive: true });
      // A real MP4: a public link serves only what it can scrub (THO-894).
      const rendition = mp4WithLocationTho894({ location: false });
      await writeFile(join(dir, '.web', 'VID_1.mp4.mp4'), rendition);
      const token = tokenOf(await share().expect(200));

      const res = await rawBytesTho894(request(app()).get(`/data/concerts/media/share/${token}`)).expect(200);
      expect(Buffer.compare(res.body, rendition)).toBe(0);
    });

    it('the share link\'s photo has no location', async () => {
      const { jpeg, tiffAt, at } = jpegWithGpsTho894();
      await request(app())
        .post('/data/concerts/attendances/1/media')
        .set(...authHeader(admin))
        .attach('files', jpeg, 'IMG_1.jpg')
        .expect(201);
      const token = tokenOf(await share().expect(200));

      const res = await rawBytesTho894(request(app()).get(`/data/concerts/media/share/${token}`)).expect(200);
      expect(res.body.length).toBe(jpeg.length);
      expect(res.body.readUInt16LE(tiffAt + at.gpsIfd)).toBe(0);
      expect(res.body.includes(Buffer.from('SN-1234567890'))).toBe(false);
      expect(res.headers['content-type']).toMatch(/image\/jpeg/);
    });

    it('the share link\'s rendition has no location', async () => {
      // ffmpeg copies a source's metadata into what it writes unless told not
      // to, so a rendition can carry the phone's position as well.
      await request(app())
        .post('/data/concerts/attendances/1/media')
        .set(...authHeader(admin))
        .attach('files', Buffer.from('original bytes'), 'VID_1.mp4')
        .expect(201);
      prisma.concertMedia.findUnique = vi.fn(async () => ({
        ...owned, kind: 'VIDEO', filename: 'VID_1.mp4',
        rel_path: 'user-1/2026-06-12 Oslo - Gojira/VID_1.mp4',
      }));
      const dir = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
      await mkdir(join(dir, '.web'), { recursive: true });
      const rendition = mp4WithLocationTho894();
      await writeFile(join(dir, '.web', 'VID_1.mp4.mp4'), rendition);
      const token = tokenOf(await share().expect(200));

      const res = await rawBytesTho894(request(app()).get(`/data/concerts/media/share/${token}`)).expect(200);
      expect(res.body.length).toBe(rendition.length);
      expect(res.body.includes(Buffer.from('+59.9139+010.7522'))).toBe(false);
      expect(await readdir(join(root, 'cache', 'public'))).toEqual(['web-h1.mp4', 'web-h1.mp4.stamp']);
    });

    it('looks again at a rendition made again at the same size, which a checksum does not name', async () => {
      // A rendition is re-made under the same web-<sha>.mp4 key, so its stamp
      // must keep the mtime: stamped by size alone (as a master is), a clean
      // verdict on the old one would send the new one out unlooked at.
      await request(app())
        .post('/data/concerts/attendances/1/media')
        .set(...authHeader(admin))
        .attach('files', Buffer.from('original bytes'), 'VID_1.mp4')
        .expect(201);
      prisma.concertMedia.findUnique = vi.fn(async () => ({
        ...owned, kind: 'VIDEO', filename: 'VID_1.mp4',
        rel_path: 'user-1/2026-06-12 Oslo - Gojira/VID_1.mp4',
      }));
      const dir = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
      await mkdir(join(dir, '.web'), { recursive: true });
      const withLocation = mp4WithLocationTho894();
      // The same file already scrubbed: clean, and exactly as long.
      const clean = applyPatches(withLocation, await planScrub(withLocation));
      const renditionPath = join(dir, '.web', 'VID_1.mp4.mp4');
      await writeFile(renditionPath, clean);
      const token = tokenOf(await share().expect(200));
      await rawBytesTho894(request(app()).get(`/data/concerts/media/share/${token}`)).expect(200);

      await writeFile(renditionPath, withLocation);
      const later = new Date(Date.now() + 60_000);
      await utimes(renditionPath, later, later);
      const res = await rawBytesTho894(request(app()).get(`/data/concerts/media/share/${token}`)).expect(200);
      expect(res.body.length).toBe(withLocation.length);
      expect(res.body.includes(Buffer.from('+59.9139+010.7522'))).toBe(false);
    });

    it('the owner\'s own download keeps the original byte for byte, location included', async () => {
      const { jpeg } = jpegWithGpsTho894();
      await request(app())
        .post('/data/concerts/attendances/1/media')
        .set(...authHeader(admin))
        .attach('files', jpeg, 'IMG_1.jpg')
        .expect(201);
      // Shared too, so the public copy exists and cannot be what /file sends.
      const token = tokenOf(await share().expect(200));
      await request(app()).get(`/data/concerts/media/share/${token}`).expect(200);

      // One token per copy: a /file token does not open /play, nor the reverse.
      for (const which of ['file', 'play']) {
        const res = await rawBytesTho894(request(app()).get(`/data/concerts/media/1/${which}?t=${signMediaToken({ mediaId: 1, userId: 'user-1', copy: which })}`)).expect(200);
        expect(Buffer.compare(res.body, jpeg)).toBe(0);
      }
    });

    it('tells the browser not to keep a copy, so a revoke is not undone by its cache', async () => {
      await uploadPhoto();
      const token = tokenOf(await share().expect(200));

      const res = await request(app()).get(`/data/concerts/media/share/${token}`).expect(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
    });

    it('answers 404 for a token that was never issued', async () => {
      // Shaped like a real one, so this asks the database and finds nothing.
      await request(app()).get(`/data/concerts/media/share/${generateShareToken()}`).expect(404);
      expect(prisma.mediaShareLink.findUnique).toHaveBeenCalledTimes(1);
    });

    it('answers a share token carrying a NUL byte with 404 without asking the database', async () => {
      // Postgres refuses a NUL in a text value, so this was a 500 from a route
      // anybody can call (THO-1100). Percent-encoded: Express decodes params.
      const shapedShareTokenTho1100 = generateShareToken();
      await request(app())
        .get(`/data/concerts/media/share/%00${shapedShareTokenTho1100.slice(1)}`)
        .expect(404);
      for (const junk of ['not-a-real-token', shapedShareTokenTho1100.slice(1), `${shapedShareTokenTho1100}A`, `${shapedShareTokenTho1100.slice(1)}%2B`]) {
        await request(app()).get(`/data/concerts/media/share/${junk}`).expect(404);
      }
      expect(prisma.mediaShareLink.findUnique).not.toHaveBeenCalled();
    });

    it('answers 404, not 403, once the link has been revoked', async () => {
      // A 403 would confirm the token had once been real.
      await uploadPhoto();
      const token = tokenOf(await share().expect(200));
      await revoke().expect(204);

      await request(app()).get(`/data/concerts/media/share/${token}`).expect(404);
    });

    it('answers 404 once the link has expired, with no revoke needed', async () => {
      await uploadPhoto();
      const expiredToken = generateShareToken();
      links.push({
        id: 99, media_id: 1, token: expiredToken, created_at: new Date(Date.now() - 13 * 3600e3),
        expires_at: new Date(Date.now() - 3600e3), revoked_at: null,
      });

      await request(app()).get(`/data/concerts/media/share/${expiredToken}`).expect(404);
      expect(prisma.mediaShareLink.findUnique).toHaveBeenCalledTimes(1);
    });

    it('answers 404 when the file behind a live link has since been deleted', async () => {
      await uploadPhoto();
      const token = tokenOf(await share().expect(200));
      prisma.concertMedia.findUnique = vi.fn(async () => null);

      await request(app()).get(`/data/concerts/media/share/${token}`).expect(404);
    });
  });

  describe('a moment of a video', () => {
    const clipRow = {
      ...owned, kind: 'VIDEO', filename: 'VID_1.mp4', duration_ms: 240_000,
      rel_path: 'user-1/2026-06-12 Oslo - Gojira/VID_1.mp4',
    };
    const clipsDir = () => join(root, 'cache', 'clips');
    const shareMoment = (range) => request(app())
      .post('/data/concerts/media/1/share')
      .set(...authHeader(user))
      .send(range);
    const open = (token) => request(app()).get(`/data/concerts/media/share/${token}`);

    beforeEach(() => {
      prisma.concertMedia.findUnique = vi.fn(async () => clipRow);
    });

    it('asks the rendition service to cut it, and says it is on its way', async () => {
      const res = await shareMoment({ start_ms: 83_000, end_ms: 101_000 }).expect(200);

      expect(res.body.data).toMatchObject({ start_ms: 83_000, end_ms: 101_000, status: 'preparing' });
      const id = links.at(-1).id;
      const written = JSON.parse(await readFile(join(clipsDir(), `${id}.json`), 'utf8'));
      expect(written).toMatchObject({
        id, rel_path: clipRow.rel_path, start_ms: 83_000, end_ms: 101_000,
      });
    });

    it('names the cut by the link\'s id and never writes its token to disk', async () => {
      // The token is the credential; the cache is a directory anyone on the
      // box can list.
      const res = await shareMoment({ start_ms: 83_000, end_ms: 101_000 }).expect(200);
      const token = tokenOf(res);

      const names = await readdir(clipsDir());
      const contents = await Promise.all(names.map((n) => readFile(join(clipsDir(), n), 'utf8')));
      expect([...names, ...contents].join('\n')).not.toContain(token);
    });

    it('hands back the same link for the same moment, and a new one for another', async () => {
      const first = await shareMoment({ start_ms: 83_000, end_ms: 101_000 }).expect(200);
      const again = await shareMoment({ start_ms: 83_000, end_ms: 101_000 }).expect(200);
      const other = await shareMoment({ start_ms: 150_000, end_ms: 160_000 }).expect(200);
      const whole = await share().expect(200);

      expect(tokenOf(again)).toBe(tokenOf(first));
      expect(new Set([first, other, whole].map(tokenOf)).size).toBe(3);
      expect(whole.body.data).toMatchObject({ start_ms: null, end_ms: null, status: 'ready' });
    });

    it('reports the moment ready once the service has cut it', async () => {
      await shareMoment({ start_ms: 83_000, end_ms: 101_000 }).expect(200);
      await writeFile(join(clipsDir(), `${links.at(-1).id}.mp4`), 'clip bytes');

      const res = await shareMoment({ start_ms: 83_000, end_ms: 101_000 }).expect(200);
      expect(res.body.data.status).toBe('ready');
    });

    describe('checked without asking for a link (THO-1368)', () => {
      const momentTho1368 = { start_ms: 83_000, end_ms: 101_000 };

      it('reports the same link preparing, then ready, then failed', async () => {
        const shared = await shareMoment(momentTho1368).expect(200);
        const cut = join(clipsDir(), `${links.at(-1).id}.mp4`);

        const preparing = await checkTho1368(momentTho1368).expect(200);
        expect(preparing.body).toEqual(shared.body);
        expect(preparing.body.data.status).toBe('preparing');

        await writeFile(cut, 'clip bytes');
        const ready = await checkTho1368(momentTho1368).expect(200);
        expect(ready.body.data).toEqual({ ...shared.body.data, status: 'ready' });

        const { rm } = await import('node:fs/promises');
        await rm(cut);
        await writeFile(`${cut}.failed`, 'ffprobe exited 1');
        const failed = await checkTho1368(momentTho1368).expect(200);
        expect(failed.body.data).toEqual({ ...shared.body.data, status: 'failed' });
        expect(prisma.mediaShareLink.create).toHaveBeenCalledTimes(1);
      });

      it('says none for a moment when only the whole file is shared', async () => {
        await share().expect(200);
        const res = await checkTho1368(momentTho1368).expect(200);
        expect(res.body.data).toEqual({ status: 'none' });
        expect(prisma.mediaShareLink.create).toHaveBeenCalledTimes(1);
      });

      it('says none for the whole file when only a moment is shared', async () => {
        await shareMoment(momentTho1368).expect(200);
        const res = await checkTho1368().expect(200);
        expect(res.body.data).toEqual({ status: 'none' });
        expect(prisma.mediaShareLink.create).toHaveBeenCalledTimes(1);
      });

      it('finds the link by the range as asked, when its end is past the video\'s length', async () => {
        const asked = { start_ms: 200_000, end_ms: 999_000 };
        const shared = await shareMoment(asked).expect(200);
        expect(shared.body.data.end_ms).toBeNull();

        expect((await checkTho1368(asked).expect(200)).body).toEqual(shared.body);
        // And by the range as answered, which is what the lightbox sends back.
        expect((await checkTho1368({ start_ms: 200_000 }).expect(200)).body).toEqual(shared.body);
      });

      it('refuses a moment of a photograph', async () => {
        prisma.concertMedia.findUnique = vi.fn(async () => owned);
        const res = await checkTho1368({ start_ms: 0, end_ms: 5000 }).expect(400);
        expect(res.body.error).toMatch(/only a video/i);
      });

      it('refuses a moment under a second, and a repeated or non-integer time', async () => {
        await checkTho1368({ start_ms: 5000, end_ms: 5400 }).expect(400);
        await checkTho1368({ start_ms: 1.5, end_ms: 5000 }).expect(400);
        await checkTho1368({ start_ms: -1, end_ms: 5000 }).expect(400);
        await checkTho1368({ start_ms: 'soon' }).expect(400);
        await checkTho1368('start_ms=').expect(400);
        await checkTho1368('start_ms=1000&start_ms=2000&end_ms=9000').expect(400);
        expect(prisma.mediaShareLink.findFirst).not.toHaveBeenCalled();
      });

      it('leaves no cut request behind when a stop lands during a check', async () => {
        await shareMoment(momentTho1368).expect(200);
        const { rm } = await import('node:fs/promises');
        await rm(join(root, 'cache'), { recursive: true, force: true });
        // The link is read as live, and then the answer is slow to arrive:
        // time enough for a stop to finish if nothing held it back.
        const find = prisma.mediaShareLink.findFirst;
        let reading;
        const read = new Promise((resolve) => { reading = resolve; });
        prisma.mediaShareLink.findFirst = vi.fn(async (args) => {
          const link = await find(args);
          reading();
          await sleep(50);
          return link;
        });

        const checking = checkTho1368(momentTho1368).then((res) => res);
        await read;
        await revoke().expect(204);
        expect((await checking).status).toBe(200);

        expect(await readdir(clipsDir())).toEqual([]);
        expect((await checkTho1368(momentTho1368).expect(200)).body.data).toEqual({ status: 'none' });
      });

      it('asks for the cut again when cache/ has been cleared out from under it', async () => {
        await shareMoment(momentTho1368).expect(200);
        const { rm } = await import('node:fs/promises');
        await rm(join(root, 'cache'), { recursive: true, force: true });

        const res = await checkTho1368(momentTho1368).expect(200);
        expect(res.body.data.status).toBe('preparing');
        expect(await readdir(clipsDir())).toEqual([`${links.at(-1).id}.json`]);
      });
    });

    it('refuses a moment of a photograph', async () => {
      prisma.concertMedia.findUnique = vi.fn(async () => owned);
      const res = await shareMoment({ start_ms: 0, end_ms: 5000 }).expect(400);
      expect(res.body.error).toMatch(/only a video/i);
      expect(prisma.mediaShareLink.create).not.toHaveBeenCalled();
    });

    it('refuses a moment shorter than a second, or times that are not whole milliseconds', async () => {
      await shareMoment({ start_ms: 5000, end_ms: 5400 }).expect(400);
      await shareMoment({ start_ms: 1.5, end_ms: 5000 }).expect(400);
      await shareMoment({ start_ms: -1, end_ms: 5000 }).expect(400);
      expect(prisma.mediaShareLink.create).not.toHaveBeenCalled();
    });

    it('tells a recipient who is early to wait, without pretending the page is the clip', async () => {
      const token = tokenOf(await shareMoment({ start_ms: 83_000, end_ms: 101_000 }).expect(200));

      const res = await open(token).expect(503);
      expect(res.headers['retry-after']).toBe('5');
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.headers['content-type']).toMatch(/text\/html/);
      expect(res.text).toMatch(/still being prepared/);
    });

    it('serves the cut, not the whole video, once it exists', async () => {
      const token = tokenOf(await shareMoment({ start_ms: 83_000, end_ms: 101_000 }).expect(200));
      // A real MP4: a public link serves only what it can scrub (THO-894).
      const cut = mp4WithLocationTho894({ location: false });
      await writeFile(join(clipsDir(), `${links.at(-1).id}.mp4`), cut);

      const res = await rawBytesTho894(open(token)).expect(200);
      expect(Buffer.compare(res.body, cut)).toBe(0);
      expect(res.headers['content-type']).toMatch(/video\/mp4/);
      expect(res.headers['cache-control']).toBe('private, no-store');
    });

    it('a shared moment has no location', async () => {
      const token = tokenOf(await shareMoment({ start_ms: 83_000, end_ms: 101_000 }).expect(200));
      const id = links.at(-1).id;
      await writeFile(join(clipsDir(), `${id}.mp4`), mp4WithLocationTho894());

      const res = await rawBytesTho894(open(token)).expect(200);
      expect(res.body.includes(Buffer.from('+59.9139+010.7522'))).toBe(false);
      expect(res.headers['cache-control']).toBe('private, no-store');

      // And the scrubbed copy goes with the cut when the link is stopped.
      expect(await readdir(join(root, 'cache', 'public'))).toEqual([`clip-${id}.mp4`, `clip-${id}.mp4.stamp`]);
      await revoke().expect(204);
      expect(await readdir(join(root, 'cache', 'public'))).toEqual([]);
    });

    it('answers 404 for a moment it cannot scrub, never the cut as it is', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const token = tokenOf(await shareMoment({ start_ms: 83_000, end_ms: 101_000 }).expect(200));
      await writeFile(join(clipsDir(), `${links.at(-1).id}.mp4`), 'not an mp4');

      const res = await open(token).expect(404);
      expect(res.headers['cache-control']).toBeUndefined();
      warn.mockRestore();
    });

    it('answers 404 for a moment ffmpeg refused, rather than a page promising it', async () => {
      const token = tokenOf(await shareMoment({ start_ms: 83_000, end_ms: 101_000 }).expect(200));
      await writeFile(join(clipsDir(), `${links.at(-1).id}.mp4.failed`), 'ffprobe exited 1');

      await open(token).expect(404);
    });

    it('asks for the cut again when cache/ has been cleared out from under it', async () => {
      const token = tokenOf(await shareMoment({ start_ms: 83_000, end_ms: 101_000 }).expect(200));
      const { rm } = await import('node:fs/promises');
      await rm(join(root, 'cache'), { recursive: true, force: true });

      await open(token).expect(503);
      expect(await readdir(clipsDir())).toEqual([`${links.at(-1).id}.json`]);
    });

    it('stops every link to the video on revoke, and deletes the cuts', async () => {
      const token = tokenOf(await shareMoment({ start_ms: 83_000, end_ms: 101_000 }).expect(200));
      await writeFile(join(clipsDir(), `${links.at(-1).id}.mp4`), 'just the moment');
      const whole = tokenOf(await share().expect(200));

      await revoke().expect(204);

      await open(token).expect(404);
      await open(whole).expect(404);
      expect(await readdir(clipsDir())).toEqual([]);
    });
  });
});
