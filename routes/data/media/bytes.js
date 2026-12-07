/**
 * The routes that serve bytes.
 *
 * Deliberately no `auth` middleware. An <img src> and a <video src> issue their
 * own requests and cannot attach an Authorization header, so these authenticate
 * on the signed token in the query string instead. The token carries the media
 * id and the copy, so one valid URL unlocks one copy of one file and not the
 * archive.
 *
 * res.sendFile goes through `send`, which already implements Range and
 * conditional gets. That is the whole of video seeking support.
 *
 * Split out of routes/data/media.js, which had grown to 1715 lines and
 * fourteen endpoints. media.js mounts this and its siblings in their
 * original declaration order — the manifest test in media.test.js pins
 * the resulting surface.
 */
const express = require('express');
const path = require('node:path');

const prisma = require('../../../prisma/client');
const { fail } = require('../../../utils/apiResponse');
const { resolveArchivePath } = require('../../../utils/mediaPaths');
const { ensureThumb, ensureDisplay } = require('../../../utils/mediaThumbs');
const { playableFor } = require('../../../utils/mediaRenditions');
const { verifyMediaToken } = require('../../../utils/mediaTokens');
const { isActiveShareLink, isShareTokenShape } = require('../../../utils/mediaShareToken');
const { rateLimiter } = require('../../../utils/rateLimiter');
const { clipFiles, isClip, prepareClip } = require('../../../utils/mediaClips');
const { ensurePublicCopy, masterCopyKey, renditionCopyKey } = require('../../../utils/mediaPublicCopy');
const { albumServesFile } = require('../../../utils/mediaAlbumShare');
const { createSlotCounter } = require('../../../utils/openSlots');
const { ipBucket } = require('../../../utils/clientIp');
const { withOwner, liveAlbumLink, INT32_MAX } = require('./shared');

const router = express.Router();
const INLINE_MEDIA_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.mp4']);

// The owner-token routes: one row's file, poster, viewing copy or original.
async function serveMedia(req, res, which) {
  try {
    // A plain parseInt accepts '1abc' as 1 and would serve media 1 under a
    // path meant to 404. Not exploitable on its own — the token still has to
    // be signed for that id — but the param should mean what it looks like.
    if (!/^[1-9]\d*$/.test(req.params.id)) return res.status(400).end();
    const mediaId = parseInt(req.params.id, 10);

    // `which` is the route's own name, so a token minted for the thumbnail
    // does not open the original here.
    const verdict = verifyMediaToken(req.query.t, { mediaId, copy: which });
    if (!verdict.ok) {
      console.warn(`[media] refused ${mediaId}: ${verdict.reason}`);
      return res.status(401).end();
    }

    const row = await prisma.concertMedia.findUnique({
      where: { id: mediaId },
      include: withOwner,
    });
    if (!row) return res.status(404).end();
    // Ownership is re-checked against the database, not taken from the token.
    // A token stays valid for six to seven hours, and the file may have
    // changed hands or been detached in that time. Not found rather than
    // forbidden, as for a row that does not exist: which ids exist, and that
    // one is somebody else's now, is not the token holder's to learn.
    if (row.attendance_rel.wishlist_rel.user_id !== verdict.userId) return res.status(404).end();

    // A download, asked for as one. The app is served from another origin,
    // where the browser ignores <a download>, so a link to /file navigated the
    // app away to the photograph instead of saving it. Content-Disposition is
    // the one way a cross-origin response can say "save this", and it carries
    // the archive's name for the file rather than the id in the URL.
    if (which === 'file' && req.query.download === '1') res.attachment(row.filename);

    return await sendMediaBytes(res, row, which, `GET /media/:id/${which}`);
  } catch (err) {
    return fail(res, err, { context: `GET /media/:id/${which}` });
  }
}

/**
 * Stream one row's bytes, once the caller has been authorized by whatever
 * means its route uses. Shared by the owner-token routes above and the public
 * share route below, so both get the same confinement, caching and
 * mid-body-abort handling.
 *
 * Throws on an archive-escape refusal; the caller's catch logs it.
 *
 * `cacheControl` overrides the header below for a caller whose authorization
 * can end before the bytes change — see the share route.
 *
 * `publicCopy` is set by the routes a stranger reaches (THO-894): an original
 * or a rendition is then served as its scrubbed copy, never as itself. The
 * thumbnail, a photograph's viewing copy and a poster need nothing — sharp
 * writes them without EXIF (writeWebp never asks for withMetadata()).
 */
async function sendMediaBytes(res, row, which, context, { cacheControl, publicCopy = false } = {}) {
  // Resolved before the thumb/poster branch, and outside its try: an
  // archive-escape refusal here is the single most important thing these
  // routes can produce and must reach the outer catch and get logged, not
  // be caught below and mistaken for "this video has no poster".
  const archivePath = resolveArchivePath(row.rel_path);

  let absPath;
  // A rendition that appears later must not be masked by a year-old cached
  // original, so `immutable` is only claimed once there is nothing left to
  // supersede. See the Cache-Control below.
  let servingOriginalForPlayback = false;
  // Set for the copies that are the archive's own bytes — the master, or a
  // video's rendition — which are the ones a public route must scrub.
  let archiveBytes = false;
  let publicKey = null;
  // A master's key is its own checksum; a rendition's is made again under
  // the same name. See keyedByContent in mediaPublicCopy.js.
  let keyedByContent = false;
  // /view is what the lightbox shows. A video's viewing copy is whatever /play
  // chooses, so for a video /view is /play in every respect — the short cache
  // while the original stands in for a rendition included.
  if (which === 'play' || (which === 'view' && row.kind === 'VIDEO')) {
    const chosen = await playableFor(archivePath, row.kind);
    absPath = chosen.absPath;
    servingOriginalForPlayback = !chosen.rendition && row.kind === 'VIDEO';
    archiveBytes = true;
    publicKey = chosen.rendition ? renditionCopyKey(row) : masterCopyKey(row);
    keyedByContent = !chosen.rendition;
  } else if (which === 'thumb') {
    try {
      absPath = await ensureThumb({
        absPath: archivePath, kind: row.kind, sha256: row.sha256, relPath: row.rel_path,
      });
    } catch (err) {
      if (err.code !== 'NO_POSTER' && err.code !== 'NO_SOURCE') throw err;
      // A video whose poster extraction failed in the browser has none, and
      // nothing here can decode one. NO_SOURCE is the same answer for a
      // photo whose original is gone, which is what the file route already
      // says about the same row. 404 so the grid draws its placeholder
      // rather than retrying an image that is never coming.
      return res.status(404).end();
    }
  } else if (which === 'view') {
    // A photograph's is a copy sized for a screen, made on first request and
    // keyed by checksum like a thumbnail, which is why the immutable cache
    // below suits it.
    try {
      absPath = await ensureDisplay({ absPath: archivePath, sha256: row.sha256 });
    } catch (err) {
      // An original that is gone, answered as the thumb route answers it.
      if (err.code !== 'NO_SOURCE') throw err;
      return res.status(404).end();
    }
  } else {
    absPath = archivePath;
    archiveBytes = true;
    publicKey = masterCopyKey(row);
    keyedByContent = true;
  }

  if (publicCopy && archiveBytes) {
    absPath = await publicCopyOr404(res, {
      absPath, key: publicKey, keyedByContent, what: `media ${row.id}`,
    });
    if (!absPath) return undefined;
  }

  // Immutable: these paths are keyed by content that never changes in place.
  // A replaced photo is a new row with a new id.
  //
  // Except one case. /play serves the original until the rendition service
  // reaches that clip, and then serves the rendition from the same URL — so
  // telling the browser to keep the original for a year would hide the
  // rendition behind a cache entry nothing can invalidate. Five minutes keeps
  // a scroll cheap and lets the better copy arrive.
  res.set('Cache-Control', cacheControl ?? (servingOriginalForPlayback
    ? 'private, max-age=300'
    : 'private, max-age=31536000, immutable'));
  return sendFileSafely(res, absPath, context);
}

/**
 * The scrubbed copy to hand a stranger, or null once a 404 has been sent.
 *
 * Fail closed: a file that cannot be scrubbed is refused, never served as it
 * is. 404 rather than 500 because it is not a fault a retry will cure, and it
 * is what the share routes say about a file that is not there. The headers a
 * route set for the file it expected to send go, so the miss is not cached.
 */
async function publicCopyOr404(res, {
  absPath, key, keyedByContent = false, what,
}) {
  try {
    if (!key) throw Object.assign(new Error('no checksum to name its copy by'), { code: 'UNSCRUBBABLE' });
    return await ensurePublicCopy({ absPath, key, keyedByContent });
  } catch (err) {
    if (err.code !== 'UNSCRUBBABLE' && err.code !== 'NO_SOURCE') throw err;
    console.warn(`[media] not serving ${what} publicly: ${err.message}`);
    res.removeHeader('Cache-Control');
    res.removeHeader('Content-Disposition');
    res.removeHeader('Content-Type');
    res.status(404).end();
    return null;
  }
}

/**
 * res.sendFile, with the error handling every byte route here needs. Separate
 * from sendMediaBytes because a shared moment is not a row's file at all — it
 * is a cut in the cache — and needs exactly the same care.
 *
 * The caller sets Cache-Control first.
 */
function sendFileSafely(res, absPath, context) {
  // `send` defaults to dotfiles: 'ignore' and 404s a path with a dot segment
  // regardless of permissions. A poster lives at <show>/.posters/<name>.webp,
  // so without this every video thumb was a silent placeholder even with the
  // poster sitting right there on disk. It applies to the file route too,
  // and for a reason that has nothing to do with posters: with no `root`
  // option set, send tests every segment of the ABSOLUTE path, so a single
  // dot directory anywhere in MEDIA_ROOT turns every download in the archive
  // into a 404. resolveArchivePath has already confined the path by this
  // point, so send's dotfile heuristic guards nothing here and only breaks
  // deploys whose mount happens to sit under a hidden directory.
  const sendOpts = { dotfiles: 'allow' };
  res.set('X-Content-Type-Options', 'nosniff');

  // Old uploads may already have a filename such as .svg or .html even
  // though the route only accepts media. Never let an extension turn those
  // bytes into an active same-origin document when someone opens a share URL.
  const extension = path.extname(absPath).toLowerCase();
  if (!INLINE_MEDIA_EXTENSIONS.has(extension)) {
    res.attachment(path.basename(absPath));
    res.type('application/octet-stream');
  }

  // mime-types 3 answers application/mp4 for .mp4, and send takes its word. A
  // <video> plays that regardless, but a share link opened straight in a
  // browser tab can be offered as a download instead of played. Every .mp4
  // here is a video — renditions, cut moments, phone originals — and send
  // keeps a type that is already set.
  if (absPath.endsWith('.mp4')) res.type('video/mp4');

  return res.sendFile(absPath, sendOpts, (err) => {
    if (!err) return;
    // send's ENOENT carries a 404 status, and the global handler keeps an
    // error's message for any status under 500 even in production — which
    // would otherwise hand an absolute archive path on this container back
    // to the browser. The caller is already authorized for this file, so this
    // is closing a filesystem-layout leak, not a data leak.
    if (err.code === 'ENOENT') {
      // An immutable Cache-Control is set before sendFile runs, so
      // without this it is still on the response when this 404 goes out —
      // and the browser is told to remember the miss for a year. The
      // condition that produces it is usually transient (a share that
      // dropped, or mounted late after a restart), so every tile looked at
      // during the outage stayed broken long after it ended.
      res.removeHeader('Cache-Control');
      return res.status(404).end();
    }
    // Passing a callback here opts out of Express's own next(err) handling
    // (see res.sendFile's source: "if (done) return done(err)"), so
    // anything past ENOENT has to be logged and answered here, not thrown —
    // this runs after the surrounding try/catch has already returned.
    //
    // Opting out also loses the res.headersSent guard that Express's default
    // error handler applies, and that is the half that bites. Every error
    // send reports mid-body arrives after the headers: the common one is a
    // client that closed the tab or seeked in a video, which send reports as
    // "Request aborted". Calling fail() there tried to write a second
    // response, threw ERR_HTTP_HEADERS_SENT from inside send's own callback
    // where nothing catches it, and index.js answers uncaughtException with
    // process.exit(1) — so one viewer scrubbing a video took the whole API
    // down with it, on a feature whose stated premise is a flaky home
    // connection. Once the response is committed the only honest move is to
    // log it and drop the socket.
    if (res.headersSent) {
      console.error(`[${new Date().toISOString()}] ${context} aborted mid-body`, err);
      return res.destroy();
    }
    return fail(res, err, { context });
  });
}

router.get('/media/:id/file', (req, res) => serveMedia(req, res, 'file'));
// The viewing copy: the web rendition when one has been made, the original
// until then. Separate from /file so a download always gets the master.
router.get('/media/:id/play', (req, res) => serveMedia(req, res, 'play'));
router.get('/media/:id/thumb', (req, res) => serveMedia(req, res, 'thumb'));
// The lightbox's copy: a photograph at screen size rather than the phone's
// full-resolution original, and for a video exactly what /play answers.
router.get('/media/:id/view', (req, res) => serveMedia(req, res, 'view'));

/**
 * A share link, opened by someone with no account.
 *
 * Unknown, revoked and expired all answer 404, never 403 — the calendar feed's
 * rule, for the same reason: a different answer would confirm the token
 * exists.
 *
 * Always the /play copy, for either kind: for a photograph that is the
 * original, and for a video it is the web rendition when there is one. The
 * link has to just work when a browser is pointed straight at it, and a 4K
 * HEVC master does not.
 *
 * A moment of a video is its own cut, made by the rendition service; until it
 * exists the link answers a page that says so and reloads itself.
 *
 * Whatever it serves is the scrubbed copy (THO-894): the recipient has no
 * account, the link can be forwarded, and a phone original says where it was
 * taken — at home, for a photograph taken before leaving for the show. Owner
 * routes above keep the untouched master.
 *
 * no-store, not the byte routes' year-long immutable: the link is meant to
 * stop working, and a cached copy would keep opening in the recipient's
 * browser after it had been revoked.
 */
const shareLimiter = rateLimiter({
  message: 'Too many requests for this link, please try again later.',
  windowMs: 60 * 60 * 1000,
  max: 300,
});

const SHARE_CONTEXT = 'GET /media/share/:token';

// For a recipient who opens a moment before it has been cut. Few will — the
// owner sees "preparing" and usually waits — so this only has to be honest and
// come back on its own. 503 with Retry-After rather than 200, so nothing
// mistakes the page for the clip.
const PREPARING_PAGE = '<!doctype html><meta charset="utf-8">'
  + '<meta name="viewport" content="width=device-width, initial-scale=1">'
  + '<meta http-equiv="refresh" content="5"><title>Almost ready</title>'
  + '<p style="font:16px/1.5 system-ui,sans-serif;margin:2rem">'
  + 'This clip is still being prepared. The page will reload by itself in a few seconds.</p>';

async function servePublicShare(req, res) {
  try {
    // Shaped like a generated token before Postgres sees it; see
    // isShareTokenShape for the 500 a NUL byte used to be.
    if (!isShareTokenShape(req.params.token)) return res.status(404).end();
    const link = await prisma.mediaShareLink.findUnique({ where: { token: req.params.token } });
    if (!isActiveShareLink(link)) return res.status(404).end();

    const row = await prisma.concertMedia.findUnique({ where: { id: link.media_id } });
    if (!row) return res.status(404).end();

    if (!isClip(link)) {
      return await sendMediaBytes(res, row, 'play', SHARE_CONTEXT, { cacheControl: 'private, no-store', publicCopy: true });
    }

    const status = await prepareClip(link, row);
    res.set('Cache-Control', 'private, no-store');
    if (status === 'ready') {
      // A cut keeps the source's metadata unless the service is told not to,
      // so it is scrubbed like an original. Keyed by the link, as the cut is.
      const cut = await publicCopyOr404(res, {
        absPath: clipFiles(link.id).output, key: `clip-${link.id}.mp4`, what: `moment ${link.id} of media ${row.id}`,
      });
      return cut && sendFileSafely(res, cut, SHARE_CONTEXT);
    }
    // A cut ffmpeg refused will not succeed on a reload, so not the page that
    // promises one.
    if (status === 'failed') return res.status(404).end();
    res.set('Retry-After', '5');
    return res.status(503).type('html').send(PREPARING_PAGE);
  } catch (err) {
    return fail(res, err, { context: SHARE_CONTEXT });
  }
}

router.get('/media/share/:token', shareLimiter, servePublicShare);

/**
 * One file of a shared night, opened by someone with no account (THO-892).
 *
 * The album's token is the credential, and it unlocks only the files filed
 * under the attendances the link names — checked against the row here, with
 * the owner, so a media id from somewhere else in the archive answers exactly
 * as a file that does not exist does. 404 throughout, as for the single-file
 * link, and for the same reason.
 *
 * /file is the archive master, always as a download: that is the full-quality
 * copy the album is for, and a 4K HEVC original navigated to is a blank tab in
 * most browsers. /view and /thumb are what the page shows.
 *
 * /file, and /view of a video, are scrubbed copies (THO-894), for the reason
 * the single link's is.
 *
 * A budget far above the single link's 300 an hour. That one is a single
 * request per opening; this is a grid of thumbnails, and a video being
 * scrubbed is a Range request per seek.
 */
const albumBytesLimiter = rateLimiter({
  message: 'Too many requests for this album, please try again later.',
  windowMs: 60 * 60 * 1000,
  max: 5000,
});

/**
 * How many full-size downloads may be open at once (THO-1003). The limiter
 * above counts requests, and a /file is one request that can stream a 2 GB
 * original over the home uplink the whole archive is served from: a few of
 * those, looping, fit in 5000 an hour and stall every photo for everyone.
 *
 * Four per link: enough for one person saving a night a few files at a time,
 * or two people on the same link doing so, without one link taking the whole
 * uplink. A token holder can still occupy all four for everyone else on that
 * link; the link's owner can revoke it, and the per-client cap stops one
 * client from doing it to every link at once.
 *
 * Three per client (an IPv4 address or an IPv6 /64, as the limiter keys it):
 * below the per-link cap, so one client alone cannot fill a link, and across
 * links, so holding several links buys nothing. A browser's download manager
 * runs them one or two at a time, so a person never meets it.
 *
 * Refused with a 429, not queued: see openSlots.js. Only /file counts; a
 * thumbnail or a viewing copy is small and the page asks for hundreds.
 */
const ALBUM_DOWNLOADS_PER_TOKEN = 4;
const ALBUM_DOWNLOADS_PER_IP = 3;
const albumDownloadsByToken = createSlotCounter({ max: ALBUM_DOWNLOADS_PER_TOKEN });
const albumDownloadsByIp = createSlotCounter({ max: ALBUM_DOWNLOADS_PER_IP });

/**
 * Takes a download slot for this client and this link, held until the
 * response ends. False, and nothing held, when either is full.
 *
 * Released on 'finish' (the last byte handed to the socket) and on 'close'
 * (the connection went, which is also how a client hanging up mid-download or
 * before the handler answered shows itself). Every way this handler ends —
 * a file sent, a 404, a 500 from the catch — goes through one or both, and
 * the releases are idempotent, so the slot is given back exactly once.
 */
function holdAlbumDownloadSlot(req, res) {
  const releaseIp = albumDownloadsByIp.tryAcquire(ipBucket(req.ip));
  if (!releaseIp) return false;
  const releaseToken = albumDownloadsByToken.tryAcquire(String(req.params.token));
  if (!releaseToken) {
    releaseIp();
    return false;
  }
  const release = () => {
    releaseToken();
    releaseIp();
  };
  res.once('finish', release);
  res.once('close', release);
  return true;
}

const ALBUM_BYTES_CONTEXT = 'GET /album-shares/:token/media/:id/:which';
const ALBUM_COPIES = new Set(['thumb', 'view', 'file']);

async function servePublicAlbumMedia(req, res) {
  // Taken here, before the first await, and not once the link and row are
  // known. A client that hangs up while the database is asked would otherwise
  // have its 'close' fire before a listener existed to release on it, and the
  // slot would be held for the life of the process. Taken before the link is
  // checked, an unknown token holds a slot only for as long as its 404 takes.
  if (req.params.which === 'file' && !holdAlbumDownloadSlot(req, res)) {
    return res.status(429).json({ error: 'Too many downloads open at once, please wait for one to finish.' });
  }
  try {
    const { which } = req.params;
    // At most ten digits and inside a 32-bit Int: a longer id reaching Prisma
    // is a thrown validation error and a 500, from a route a stranger can call.
    if (!ALBUM_COPIES.has(which) || !/^[1-9]\d{0,9}$/.test(req.params.id)) return res.status(404).end();
    const mediaId = Number(req.params.id);
    if (mediaId > INT32_MAX) return res.status(404).end();

    const link = await liveAlbumLink(req.params.token);
    if (!link) return res.status(404).end();

    // Its night, its owner, and for a link to the night's picks a file that
    // is picked (THO-849) — the question the listing asks, so a file the page
    // does not show is not one the token opens.
    const row = await prisma.concertMedia.findUnique({ where: { id: mediaId }, include: withOwner });
    if (!albumServesFile(link, row)) return res.status(404).end();

    if (which === 'file') res.attachment(row.filename);

    // no-store for the same reason as the single link: it is meant to stop
    // working. A thumbnail is kept but asked about every time (no-cache): a
    // grid of hundreds re-fetched over a home connection on every visit is a
    // real cost, and a revalidation that still may see it is a bodiless 304
    // off the ETag sendFile sets. It used to be kept for an hour without
    // asking (#52), so a file unpicked from a picks link stayed on that
    // link's page through its cached thumbnail; asked each time, the answer
    // is this route's own check above, and an unpicked file is a 404 at
    // once. The owner's thumbnails keep their immutable cache.
    return await sendMediaBytes(res, row, which, ALBUM_BYTES_CONTEXT, {
      cacheControl: which === 'thumb' ? 'private, no-cache' : 'private, no-store',
      publicCopy: true,
    });
  } catch (err) {
    return fail(res, err, { context: ALBUM_BYTES_CONTEXT });
  }
}

router.get('/album-shares/:token/media/:id/:which', albumBytesLimiter, servePublicAlbumMedia);

module.exports = router;
