import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import {
  mkdtemp, mkdir, writeFile, access,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, authHeader, installFakePrisma } from '../../test/routeApp.js';

// The cached thumbnail and display copy a deleted photo leaves (THO-1101).
// Its own file rather than more of media.test.js, which THO-1100 is editing.

// Installed once, before the router is imported; see media.test.js for why a
// second installFakePrisma never reaches the router.
const prisma = installFakePrisma({
  concertMedia: {},
  mediaShareLink: {},
});
const router = (await import('./media/deletes.js')).default ?? (await import('./media/deletes.js'));

const gojiraTho1101 = 'user-1/2026-06-12 Oslo - Gojira';
let root;

const existsTho1101 = (p) => access(p).then(() => true, () => false);
const cachedTho1101 = (kind, sha) => join(root, 'cache', kind, `${sha}.webp`);
const rowTho1101 = (id, filename, sha256) => ({
  id, attendance_id: 1, filename, kind: 'PHOTO', sha256, rel_path: `${gojiraTho1101}/${filename}`,
  attendance_rel: { wishlist_rel: { user_id: 'user-1' } },
});

// The photos in the archive with their sidecar, and a cached thumbnail and
// display copy for each checksum.
const seedTho1101 = async (rows) => {
  const dir = join(root, 'archive', gojiraTho1101);
  await mkdir(dir, { recursive: true });
  for (const r of rows) await writeFile(join(dir, r.filename), r.filename);
  await writeFile(join(dir, 'concert-media.json'), JSON.stringify({
    version: 1, concert_id: 8417, user_id: 'user-1', concert: {},
    files: rows.map((r) => ({ name: r.filename, kind: 'PHOTO' })),
  }));
  for (const kind of ['thumbs', 'display']) {
    await mkdir(join(root, 'cache', kind), { recursive: true });
    for (const r of rows) await writeFile(cachedTho1101(kind, r.sha256), kind);
  }
};

// findMany answers both reads the routes make: the rows by id, and which
// checksums some remaining row still has.
const findManyTho1101 = (table, stillHeld = []) => vi.fn(async ({ where }) => {
  if (where.id) return table.filter((r) => where.id.in.includes(r.id));
  return stillHeld.filter((sha) => where.sha256.in.includes(sha)).map((sha256) => ({ sha256 }));
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'media-delete-caches-'));
  process.env.MEDIA_ROOT = root;
  prisma.mediaShareLink.findMany = vi.fn(async () => []);
  prisma.concertMedia.delete = vi.fn(async () => ({}));
  prisma.concertMedia.deleteMany = vi.fn(async ({ where }) => ({ count: where.id.in.length }));
});
afterEach(() => vi.restoreAllMocks());

const app = () => buildApp(router, '/data/concerts');
const user = authHeader({ id: 'user-1', role: 'USER' });

describe('deleting media takes its cached copies (THO-1101)', () => {
  it("DELETE /media/:id removes the photo's thumbnail and display copy", async () => {
    // Keyed by checksum and outside the archive, so removeMediaFiles never saw
    // them: every deleted photo's copies stayed in cache/ for good.
    const row = rowTho1101(1, 'IMG_1.jpg', 'sha-solo');
    await seedTho1101([row]);
    prisma.concertMedia.findUnique = vi.fn(async () => row);
    prisma.concertMedia.findMany = findManyTho1101([row]);

    await request(app()).delete('/data/concerts/media/1').set(...user).expect(200);

    expect(await existsTho1101(cachedTho1101('thumbs', 'sha-solo'))).toBe(false);
    expect(await existsTho1101(cachedTho1101('display', 'sha-solo'))).toBe(false);
  });

  it('DELETE /media keeps cached copies another row still shares', async () => {
    // The same photograph uploaded to two shows has one thumbnail between
    // them; deleting one row must leave it for the other.
    const rows = [rowTho1101(1, 'IMG_1.jpg', 'sha-shared'), rowTho1101(2, 'IMG_2.jpg', 'sha-solo')];
    await seedTho1101(rows);
    prisma.concertMedia.findMany = findManyTho1101(rows, ['sha-shared']);

    const res = await request(app()).delete('/data/concerts/media').set(...user).send({ ids: [1, 2] })
      .expect(200);

    expect(res.body.data).toEqual({ deleted: [1, 2], failed: [] });
    expect(await existsTho1101(cachedTho1101('thumbs', 'sha-shared'))).toBe(true);
    expect(await existsTho1101(cachedTho1101('display', 'sha-shared'))).toBe(true);
    expect(await existsTho1101(cachedTho1101('thumbs', 'sha-solo'))).toBe(false);
    expect(await existsTho1101(cachedTho1101('display', 'sha-solo'))).toBe(false);
  });

  it('a cache unlink failure does not fail the delete', async () => {
    // A directory where the thumbnail should be: unlink refuses it with
    // something other than ENOENT. The photo and its row are already gone by
    // then, so the caller must still hear that the delete worked.
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const row = rowTho1101(1, 'IMG_1.jpg', 'sha-stuck');
    // Seeded under another checksum, so the thumbs folder exists but holds no
    // file at the path the delete will try.
    await seedTho1101([{ ...row, sha256: 'other' }]);
    await mkdir(cachedTho1101('thumbs', 'sha-stuck'), { recursive: true });
    prisma.concertMedia.findUnique = vi.fn(async () => row);
    prisma.concertMedia.findMany = findManyTho1101([row]);

    await request(app()).delete('/data/concerts/media/1').set(...user).expect(200);

    expect(prisma.concertMedia.delete).toHaveBeenCalledWith({ where: { id: 1 } });
    expect(error.mock.calls.some(([msg]) => String(msg).includes('cached copies'))).toBe(true);
  });
});
