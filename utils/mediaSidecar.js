/**
 * The tags, stored next to the photos they describe.
 *
 * Postgres is an index that can be dropped and rebuilt. This file is the record
 * of truth, and it travels to Google Drive with the media it describes, so a
 * restore needs nothing but the folder. That is why band_name sits alongside
 * band_id and the concert's date, venue and city are copied in: a restore that
 * can only tell you "band 92" is not a restore.
 */

const { open, writeFile, rename, unlink } = require('node:fs/promises');
const { randomBytes } = require('node:crypto');
const path = require('node:path');
const { serialise } = require('./serialQueue');

const SIDECAR_NAME = 'concert-media.json';
const SIDECAR_VERSION = 1;

// A real show's sidecar is a few hundred KB at most. The cap is only there so
// a runaway or hand-pasted file cannot be read whole into memory and parsed on
// every request that touches the show (THO-1124).
const MAX_SIDECAR_BYTES = 10 * 1024 * 1024;
const MALFORMED_SIDECAR = 'MALFORMED_SIDECAR';

const isPlainEntry = (f) => f !== null && typeof f === 'object' && !Array.isArray(f);

/**
 * What is wrong with a sidecar's `files`, or null. The strings are the skip
 * reasons showPlan has always given (THO-1101), kept identical.
 */
function sidecarFilesProblem(sidecar) {
  if (!sidecar) return null;
  if (!Array.isArray(sidecar.files)) return 'files is not an array';
  if (!sidecar.files.every(isPlainEntry)) return 'files holds an entry that is not an object';
  return null;
}

// Coded and 409, so a route answers "fix the file" instead of a 500 from a
// TypeError three calls deep. No absolute path: the message reaches the client.
function malformedSidecarError(problem) {
  const err = new Error(
    `${SIDECAR_NAME} for this show is malformed (${problem}); fix it by hand or run the rebuild`,
  );
  err.code = MALFORMED_SIDECAR;
  err.status = 409;
  return err;
}

function assertSidecarFiles(sidecar) {
  const problem = sidecarFilesProblem(sidecar);
  if (problem) throw malformedSidecarError(problem);
  return sidecar;
}

function emptySidecar({ concertId, userId, concert }) {
  return {
    version: SIDECAR_VERSION,
    concert_id: concertId,
    user_id: userId,
    concert: {
      date: concert.date,
      venue: concert.venue,
      city: concert.city,
      country: concert.country,
    },
    files: [],
  };
}

// Sorted on every write. rclone compares contents, so entries appearing in
// upload order would rewrite and resync a show's sidecar whenever anything in
// it changed position.
const sortFiles = (files) => [...files].sort((a, b) => a.name.localeCompare(b.name));

function upsertFile(sidecar, entry) {
  assertSidecarFiles(sidecar);
  const rest = sidecar.files.filter((f) => f.name !== entry.name);
  return { ...sidecar, files: sortFiles([...rest, entry]) };
}

function removeFile(sidecar, filename) {
  assertSidecarFiles(sidecar);
  return { ...sidecar, files: sidecar.files.filter((f) => f.name !== filename) };
}

async function readSidecar(showDirAbs) {
  let fh;
  try {
    fh = await open(path.join(showDirAbs, SIDECAR_NAME), 'r');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  let raw;
  try {
    // Sized before it is read, so an oversized file is never held in memory.
    // No shape check here on purpose: the rebuild reads sidecars through this
    // and refuses bad entries one by one (THO-1101); a check here would turn
    // that into refusing the whole show. Writers assert instead.
    const { size } = await fh.stat();
    if (size > MAX_SIDECAR_BYTES) {
      throw malformedSidecarError(`it is ${size} bytes, over the ${MAX_SIDECAR_BYTES}-byte cap and too large to read`);
    }
    raw = await fh.readFile('utf8');
  } finally {
    await fh.close();
  }
  const parsed = JSON.parse(raw);
  // Reading a shape we do not understand and writing rows from it is worse than
  // refusing: a rebuild would overwrite good rows with half-read ones.
  if (parsed.version > SIDECAR_VERSION) {
    throw new Error(`${SIDECAR_NAME} is version ${parsed.version}, this build understands ${SIDECAR_VERSION}`);
  }
  return parsed;
}

/**
 * Write via a temp file and a rename.
 *
 * rename is atomic within a filesystem, so a crash or a full disk leaves either
 * the old sidecar or the new one, never a truncated file. Truncating this
 * particular file loses the tags for a whole show.
 */
async function writeSidecar(showDirAbs, sidecar) {
  const target = path.join(showDirAbs, SIDECAR_NAME);
  // Unique per write, not one name per folder. Deleting eleven files from a
  // show fires eleven requests at once, and with a shared name the first
  // rename moved the temp file out from under the others — six of eleven came
  // back ENOENT, and the rename that did land carried whichever writer's copy
  // happened to be on disk rather than its own.
  const temp = path.join(showDirAbs, `.${SIDECAR_NAME}.${randomBytes(6).toString('hex')}.tmp`);
  await writeFile(temp, `${JSON.stringify(sidecar, null, 2)}\n`, 'utf8');
  try {
    await rename(temp, target);
  } catch (err) {
    await unlink(temp).catch(() => {});
    throw err;
  }
}

/**
 * Read, change and write a show's sidecar as one step, serialised per folder.
 *
 * Unique temp names stop the rename collision but not the lost update
 * underneath it: two deletes of the same show both read the file before
 * either writes, so whichever writes last silently reverts the other. The
 * sidecar is the record of truth — Postgres is rebuilt from it — so a lost
 * update here is a photo that the archive still claims exists.
 *
 * The queue is per directory and in-process, which covers the API because it
 * runs as one Node process. A second process writing the same folder at the
 * same time (the rebuild script, say) is still outside it; those are run by
 * hand, not concurrently with a sweep.
 *
 * The queue itself now lives in utils/serialQueue.js, because the upload route
 * needed the same thing for a different resource. The key is prefixed so the
 * two key spaces cannot collide — `serialise` is not reentrant, and the upload
 * route calls this while holding its own lock.
 *
 * @param {string} showDirAbs
 * @param {(sidecar: object|null) => object|null} mutate - returning null writes nothing
 */
async function updateSidecar(showDirAbs, mutate) {
  return serialise(`sidecar:${showDirAbs}`, async () => {
    const current = await readSidecar(showDirAbs);
    const next = await mutate(current);
    if (next) await writeSidecar(showDirAbs, next);
    return next;
  });
}

module.exports = {
  SIDECAR_NAME, SIDECAR_VERSION, MAX_SIDECAR_BYTES, MALFORMED_SIDECAR,
  isPlainEntry, sidecarFilesProblem, malformedSidecarError, assertSidecarFiles,
  emptySidecar, upsertFile, removeFile, readSidecar, writeSidecar, updateSidecar,
};
