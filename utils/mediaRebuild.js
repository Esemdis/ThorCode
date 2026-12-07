/**
 * Turning an archive back into an index.
 *
 * Postgres holds a convenience copy of what the sidecars already say. This
 * plans the writes that reconstruct it, and — just as importantly — reports the
 * kinds of drift a restore can surface, because an archive that silently
 * disagrees with its index is worse than one that says so.
 *
 * Split from the script so the decisions are testable without a filesystem or a
 * database. collectArchive is the walk, planRebuild is the thinking, and
 * applyUpserts is the write — the last one lives here rather than in the script
 * because what it does with a row Postgres refuses is a decision too, and the
 * script is not something the suite can import without running it.
 */

const path = require('node:path');
const { readdir } = require('node:fs/promises');
const { readSidecar, SIDECAR_NAME } = require('./mediaSidecar');
const { DETACHED_DIR, slugSegment } = require('./mediaPaths');
const { namedClips } = require('./namedClips');

// user_id and concert_id together, because ConcertAttendance is
// @@unique([wishlist_id, concert_id]): a concert has one attendance row per
// user, so keying on the concert alone would hand a restore to whichever
// user's row the attendance query happened to return last, and the byte
// routes authorise from that same row's owner.
const attendanceKey = (userId, concertId) => `${userId} ${concertId}`;

const dirsIn = async (abs) =>
  (await readdir(abs, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
const filesIn = async (abs) =>
  (await readdir(abs, { withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name);

/**
 * Walk the archive on disk. Takes the root as an argument, rather than calling
 * archiveRoot() itself, so a test can point it at a temp directory instead of
 * requiring MEDIA_ROOT and a real share.
 */
async function collectArchive(rootAbs) {
  const sidecars = [];
  const filesOnDisk = {};
  const noSidecar = [];
  // Shows whose sidecar exists but cannot be read: malformed JSON, or a
  // version this build does not understand. Collected rather than thrown,
  // because the sidecar is meant to be edited by hand and restore day is the
  // only day this runs — one trailing comma used to take the whole rebuild
  // down, indexing nothing at all and naming no directory, since JSON.parse's
  // message does not carry the filename.
  const unreadableSidecars = [];

  // An archive root that is not there is an ordinary state, not a crash: the
  // rebuild may be running before the first upload, or — the case that
  // matters — against a share that failed to mount. An operator staring at a
  // stack trace has to work out that "there is nothing here, check the mount"
  // is what it meant. Only ENOENT is swallowed; a permission error is a real
  // fault and still throws.
  let users;
  try {
    users = await dirsIn(rootAbs);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return { sidecars, filesOnDisk, noSidecar, unreadableSidecars, archiveMissing: true };
  }

  for (const user of users) {
    for (const show of await dirsIn(path.join(rootAbs, user))) {
      // _detached folders name a concert_id that no longer exists, so there is
      // nothing to re-anchor them to. They stay on disk and in the backup.
      if (show === DETACHED_DIR) continue;

      const relDir = path.posix.join(user, show);
      const absDir = path.join(rootAbs, user, show);
      let data;
      try {
        data = await readSidecar(absDir);
      } catch (err) {
        // Reported against the directory, and the walk carries on. A show
        // nobody can read is drift the operator has to see, not a reason to
        // leave the other two hundred unindexed.
        unreadableSidecars.push({ relDir, reason: err.message });
        filesOnDisk[relDir] = (await filesIn(absDir)).filter((n) => !n.startsWith('.'));
        continue;
      }
      // Dotfiles are never media: .concert-media.json.tmp is a write in
      // progress, and .posters holds video poster frames the sidecar doesn't
      // list by design. Counting either as drift would be noise on every run.
      const files = (await filesIn(absDir)).filter((n) => !n.startsWith('.'));
      filesOnDisk[relDir] = files;

      if (data) sidecars.push({ relDir, data });
      // A show with no files yet (a folder created but nothing uploaded) is
      // not drift, just not started.
      else if (files.length > 0) noSidecar.push(relDir);
    }
  }

  return { sidecars, filesOnDisk, noSidecar, unreadableSidecars, archiveMissing: false };
}

/**
 * Why this entry cannot become a row, or null if it can.
 *
 * The sidecar is a text file the spec deliberately invites a human to read and
 * touch, which makes its fields exactly as untrusted as request input. An entry
 * with a quoted number or a deleted `kind` used to be passed through verbatim
 * and rejected by Prisma at insert time — on restore day, the only day this
 * script runs — where it stopped the upsert loop and left every show after it
 * in walk order unindexed, under a stack trace.
 *
 * The columns are checked against the schema, not against taste: `kind` is a
 * non-null enum, `bytes` and `sha256` are non-null, width/height/duration and
 * the two ends of a moment are nullable integers, and `picked` is a boolean.
 */
const numberOrAbsent = (v) => v === undefined || v === null
  || (typeof v === 'number' && Number.isFinite(v));

function entryProblem(f) {
  // A null in `files` is one stray comma's worth of hand edit, and reading
  // `.name` off it threw out of the whole plan (THO-1101).
  if (f === null || typeof f !== 'object' || Array.isArray(f)) return 'entry is not an object';
  if (typeof f.name !== 'string' || f.name.trim() === '') return 'name is not a non-empty string';
  if (f.kind !== 'PHOTO' && f.kind !== 'VIDEO') return `kind is ${JSON.stringify(f.kind)}, not PHOTO or VIDEO`;
  if (typeof f.bytes !== 'number' || !Number.isFinite(f.bytes)) return 'bytes is not a finite number';
  if (typeof f.sha256 !== 'string' || f.sha256 === '') return 'sha256 is not a non-empty string';
  for (const key of ['width', 'height', 'duration_ms', 'moment_start_ms', 'moment_end_ms']) {
    if (!numberOrAbsent(f[key])) return `${key} is neither a finite number nor null`;
  }
  // "true" in quotes is the likely hand edit, and read as a string it would
  // either be refused by Postgres or, coerced, pick a file nobody picked.
  if (f.picked != null && typeof f.picked !== 'boolean') return 'picked is neither true nor false';
  // Half a moment is not a shorter one. The API only ever writes the pair, so
  // one without the other is an edit to look at, not a stretch to guess.
  if ((f.moment_start_ms == null) !== (f.moment_end_ms == null)) {
    return 'moment_start_ms and moment_end_ms are not both set or both empty';
  }
  // Named clips, if any: an array of whole-millisecond ranges with a name.
  // Checked with the same rules the route applies, so a hand edit cannot put
  // a row in the index the API would have refused.
  if (f.clips != null) {
    const { error } = namedClips(f.clips, { durationMs: f.duration_ms ?? null });
    if (error) return `clips: ${error}`;
  }
  return null;
}

/**
 * @param {object} args
 * @param {Set<number>} [args.bandIds] - every Band id that exists. When given,
 *   a sidecar tag naming a band that is gone is indexed untagged and reported,
 *   rather than handed to Postgres to refuse: a deleted band used to cost every
 *   file tagged with it its place in the index on the next rebuild, since the
 *   foreign key rejected the whole row. The sidecar keeps band_name, so the
 *   tag can be put back by hand.
 */
function planRebuild({ sidecars, filesOnDisk, attendanceIds, bandIds = null }) {
  const upserts = [];
  const missingFiles = [];
  const unlistedFiles = [];
  const unknownConcerts = [];
  const mismatchedUsers = [];
  const malformedEntries = [];
  const unknownBands = [];

  for (const { relDir, data } of sidecars) {
    // Before anything reads `files` (THO-1101). A sidecar without the array
    // threw on `.length` below and stopped the plan, leaving every show after
    // it in walk order unindexed, on restore day. With no list there is
    // nothing to index and nothing to call unlisted, so the show is reported
    // once and left alone.
    if (!Array.isArray(data.files)) {
      malformedEntries.push({ relDir, name: null, reason: 'files is not an array' });
      continue;
    }

    // relDir is '<user_id>/<show folder>'. If the folder's owner and the
    // sidecar's own user_id disagree, the archive is internally inconsistent
    // and neither value is safe to trust for an attendance lookup.
    //
    // Compared through slugSegment because that is what showFolderRelPath ran
    // the id through to make the folder in the first place. Against the raw
    // id this matched only by luck: User.id is a String that merely defaults
    // to a uuid, and any id carrying a character the slug rewrites — a
    // federated 'auth0|…', a colon, a leading space — made every one of that
    // user's shows look corrupt and indexed none of their files, which is the
    // worst possible day for a restore to decide the archive is broken.
    if (slugSegment(relDir.split('/')[0]) !== slugSegment(data.user_id)) {
      mismatchedUsers.push({ relDir, sidecar_user: data.user_id });
      continue;
    }

    const present = new Set(filesOnDisk[relDir] ?? []);
    const attendanceId = attendanceIds.get(attendanceKey(data.user_id, data.concert_id));

    if (attendanceId === undefined) {
      // No attendance for this concert. The concert may have been deleted, or
      // this may be a restore onto a database that predates the show. Either
      // way, inventing an attendance would assert the user went somewhere.
      unknownConcerts.push({ relDir, concert_id: data.concert_id, files: data.files.length });
      continue;
    }

    for (const f of data.files) {
      // Checked before anything else about the entry: a bad one is bad whether
      // or not its file is on disk, and reporting it as a missing file would
      // send the operator looking for the wrong thing.
      const problem = entryProblem(f);
      if (problem) {
        malformedEntries.push({ relDir, name: f?.name ?? null, reason: problem });
        continue;
      }
      if (!present.has(f.name)) {
        // A row pointing at nothing renders as a broken tile forever, and the
        // file is not coming back from here — reporting it is the only
        // useful thing left to do.
        missingFiles.push(`${relDir}/${f.name}`);
        continue;
      }
      const bandGone = f.band_id != null && bandIds !== null && !bandIds.has(f.band_id);
      if (bandGone) {
        unknownBands.push({ relDir, name: f.name, band_id: f.band_id, band_name: f.band_name ?? null });
      }
      upserts.push({
        attendance_id: attendanceId,
        band_id: bandGone ? null : (f.band_id ?? null),
        rel_path: `${relDir}/${f.name}`,
        filename: f.name,
        kind: f.kind,
        bytes: f.bytes,
        sha256: f.sha256,
        width: f.width ?? null,
        height: f.height ?? null,
        duration_ms: f.duration_ms ?? null,
        caption: f.caption || null,
        // `|| null` rather than `?? null`: every sidecar written before songs
        // existed has no key here at all, and an undefined reaching Prisma
        // means "leave it alone" on an update rather than "no song".
        // A song names nobody without its band, so it goes with it.
        song: bandGone ? null : (f.song || null),
        // The recap's picks. Absent from every sidecar written before they
        // existed, which is the same as not picked; and `?? null` rather than
        // `|| null` for the moment, since a moment can start at 0.
        picked: f.picked === true,
        moment_start_ms: f.moment_start_ms ?? null,
        moment_end_ms: f.moment_end_ms ?? null,
        taken_at: f.taken_at ? new Date(f.taken_at) : null,
        // Replaces what the index holds for the file, so a file whose sidecar
        // has none comes out with none. See applyUpserts.
        clips: namedClips(f.clips ?? [], { durationMs: f.duration_ms ?? null }).clips,
      });
    }

    // Listed by name regardless of whether the entry validated: a file a
    // malformed entry names is accounted for, and reporting it a second time
    // as unlisted would be two complaints about one problem.
    const listed = new Set(data.files.map((f) => f?.name));
    for (const name of present) {
      if (name === SIDECAR_NAME || listed.has(name)) continue;
      // A photo that is safely backed up and completely invisible in the app.
      unlistedFiles.push(`${relDir}/${name}`);
    }
  }

  return {
    upserts, missingFiles, unlistedFiles, unknownConcerts, mismatchedUsers, malformedEntries, unknownBands,
  };
}

/**
 * Write the plan, and keep going when a row will not go in.
 *
 * A bare `for ... await` let one rejected row propagate out of the script's
 * main(), which stopped the loop and left every show after it in walk order
 * unindexed. That is a partial index plus a stack trace on restore day — the
 * only day this runs — and it is strictly worse than an index that is complete
 * apart from the rows it names.
 */
async function applyUpserts(prisma, upserts) {
  const rejected = [];
  for (const row of upserts) {
    try {
      const { clips = [], ...data } = row;
      const media = await prisma.concertMedia.upsert({
        where: { attendance_id_filename: { attendance_id: row.attendance_id, filename: row.filename } },
        create: data,
        update: data,
      });
      await prisma.$transaction([
        prisma.mediaClip.deleteMany({ where: { media_id: media.id } }),
        prisma.mediaClip.createMany({ data: clips.map((c) => ({ ...c, media_id: media.id })) }),
      ]);
    } catch (err) {
      rejected.push({ rel_path: row.rel_path, reason: err.message });
    }
  }
  return { indexed: upserts.length - rejected.length, rejected };
}

module.exports = { attendanceKey, collectArchive, planRebuild, applyUpserts };
