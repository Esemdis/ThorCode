import {
  describe, it, expect, beforeEach, afterEach, vi,
} from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  archiveStatus, archiveWarning, unwritableCaches, cacheWarning, startupWarnings,
} from './mediaHealth.js';

const ORIGINAL_ROOT = process.env.MEDIA_ROOT;

let tmp;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'media-health-'));
});

afterEach(async () => {
  if (ORIGINAL_ROOT === undefined) delete process.env.MEDIA_ROOT;
  else process.env.MEDIA_ROOT = ORIGINAL_ROOT;
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('archiveStatus', () => {
  it('reports an unset MEDIA_ROOT rather than throwing', async () => {
    // mediaRoot() throws on use, not at boot, so nothing else notices this
    // until the first byte route answers 404.
    delete process.env.MEDIA_ROOT;
    expect(await archiveStatus()).toEqual({
      root: null, readable: false, entries: null, reason: 'unconfigured',
    });
  });

  it('reports a mount point with nothing behind it', async () => {
    // What a dropped SMB share looks like: the directory is there, readable and
    // empty, and every path under it resolves to a file that is not.
    process.env.MEDIA_ROOT = tmp;
    await fs.mkdir(path.join(tmp, 'archive'));
    expect(await archiveStatus()).toMatchObject({ readable: true, entries: 0, reason: 'empty' });
  });

  it('says nothing is wrong when the archive has owners in it', async () => {
    process.env.MEDIA_ROOT = tmp;
    await fs.mkdir(path.join(tmp, 'archive', 'f09cd1f0-user'), { recursive: true });
    expect(await archiveStatus()).toMatchObject({ readable: true, entries: 1, reason: null });
  });

  it('reports a missing archive directory', async () => {
    process.env.MEDIA_ROOT = path.join(tmp, 'nowhere');
    expect(await archiveStatus()).toMatchObject({ readable: false, reason: 'missing' });
  });

  it('reports a MEDIA_ROOT that points at a file', async () => {
    const file = path.join(tmp, 'a-file');
    await fs.writeFile(file, 'x');
    process.env.MEDIA_ROOT = file;
    expect(await archiveStatus()).toMatchObject({ readable: false, reason: 'not_a_directory' });
  });
});

describe('archiveWarning', () => {
  it('stays quiet when the archive is there and populated', () => {
    expect(archiveWarning({ root: '/media/archive', readable: true, reason: null })).toBeNull();
  });

  it('names the path, because the point is to look at it', () => {
    const said = archiveWarning({ root: '/media/archive', readable: false, reason: 'missing' });
    expect(said).toContain('/media/archive');
    expect(said).toMatch(/404/);
  });

  it('suggests the mount when the archive is merely empty', () => {
    expect(archiveWarning({ root: '/media/archive', readable: true, reason: 'empty' }))
      .toMatch(/not mounted/i);
  });

  it('says so plainly when MEDIA_ROOT was never set', () => {
    expect(archiveWarning({ root: null, readable: false, reason: 'unconfigured' }))
      .toMatch(/MEDIA_ROOT is not set/);
  });
});

// Answered by a stub rather than chmod: root ignores permission bits, and CI
// or a container may well run this as root.
const denyCacheAccess = (denied, bit = fs.constants.W_OK) => {
  const realAccess = fs.access;
  return vi.spyOn(fs, 'access').mockImplementation(async (p, mode) => {
    await realAccess(p);
    if (p === denied && mode & bit) {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }
  });
};

describe('unwritableCaches', () => {
  beforeEach(() => { process.env.MEDIA_ROOT = tmp; });
  afterEach(() => { vi.restoreAllMocks(); });

  it('finds nothing wrong when the caches can be written, or can still be made', async () => {
    await fs.mkdir(path.join(tmp, 'cache', 'thumbs'), { recursive: true });
    expect(await unwritableCaches()).toEqual([]);
  });

  it('names a cache folder it may write to but not enter', async () => {
    const dir = path.join(tmp, 'cache', 'public');
    await fs.mkdir(dir, { recursive: true });
    denyCacheAccess(dir, fs.constants.X_OK);
    expect(await unwritableCaches()).toMatchObject([{ dir, reason: 'EACCES' }]);
  });

  // One case per folder, so leaving one out of the check fails here.
  it.each([
    ['thumbs', 'new photo thumbnails'],
    ['display', 'photos not opened before'],
    ['clips', 'new shared moments'],
    ['public', 'share links, album videos and album downloads not opened before'],
  ])('names cache/%s and only what that folder breaks', async (name, breaks) => {
    const dir = path.join(tmp, 'cache', name);
    await fs.mkdir(dir, { recursive: true });
    denyCacheAccess(dir);
    expect(await unwritableCaches()).toEqual([{ dir, reason: 'EACCES', breaks: [breaks] }]);
  });

  it('names the locked parent once, with everything it breaks, when the caches do not exist yet', async () => {
    const dir = path.join(tmp, 'cache');
    await fs.mkdir(dir);
    denyCacheAccess(dir);
    const blocked = await unwritableCaches();
    expect(blocked).toEqual([{ dir, reason: 'EACCES', breaks: expect.any(Array) }]);
    expect(blocked[0].breaks).toHaveLength(4);
  });
});

describe('cacheWarning', () => {
  it('stays quiet when every cache can be written', () => {
    expect(cacheWarning([])).toBeNull();
  });

  it('puts each folder beside what it breaks', () => {
    const said = cacheWarning([
      { dir: '/media/cache/thumbs', reason: 'EACCES', breaks: ['new photo thumbnails'] },
      { dir: '/media/cache/public', reason: 'EROFS', breaks: ['share links'] },
    ]);
    expect(said).toContain('/media/cache/thumbs (EACCES; breaks new photo thumbnails)');
    expect(said).toContain('/media/cache/public (EROFS; breaks share links)');
    // Nothing that failed to be written is remembered, so the fix is enough (THO-1364).
    expect(said).not.toMatch(/restart/);
  });
});

describe('startupWarnings', () => {
  const lockedCache = async () => {
    const dir = path.join(tmp, 'cache', 'public');
    await fs.mkdir(dir, { recursive: true });
    denyCacheAccess(dir);
    process.env.MEDIA_ROOT = tmp;
  };
  afterEach(() => { vi.restoreAllMocks(); });

  it('says nothing when the archive is there and the caches can be written', async () => {
    process.env.MEDIA_ROOT = tmp;
    await fs.mkdir(path.join(tmp, 'archive', 'owner'), { recursive: true });
    expect(await startupWarnings()).toEqual([]);
  });

  it('warns about a locked cache though the archive is fine', async () => {
    await fs.mkdir(path.join(tmp, 'archive', 'owner'), { recursive: true });
    await lockedCache();
    expect(await startupWarnings()).toEqual([expect.stringMatching(/cannot write to .*public/)]);
  });

  it('leaves the caches out until the archive can be read', async () => {
    await lockedCache();
    expect(await startupWarnings()).toEqual([expect.stringMatching(/unreadable \(missing\)/)]);
  });

  it('answers rather than throwing when MEDIA_ROOT is unset', async () => {
    delete process.env.MEDIA_ROOT;
    expect(await startupWarnings()).toEqual([expect.stringMatching(/MEDIA_ROOT is not set/)]);
  });

  it('is what the server logs when it starts', async () => {
    const source = await fs.readFile(new URL('../index.js', import.meta.url), 'utf8');
    expect(source).toMatch(/for \(const warning of await startupWarnings\(\)\) console\.warn\(warning\)/);
  });
});
