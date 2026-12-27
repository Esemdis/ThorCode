/**
 * Running ffmpeg or ffprobe for the rendition service, with a time limit
 * (THO-1101).
 *
 * Out of services/rendition/index.js so it can be tested without ffmpeg: the
 * tests spawn Node itself as the child. Node built-ins only, because the
 * rendition image has no node_modules (see services/rendition/Dockerfile).
 *
 * The limit is the point of the file. The service runs everything on one loop,
 * one child at a time, so a child that never exits — a stuck NFS read, a
 * decoder spinning on a damaged stream — stopped every rendition and every
 * shared moment behind it, with nothing in the log to say so.
 */

const path = require('node:path');
const { spawn } = require('node:child_process');

// How long a child gets between SIGTERM and SIGKILL. ffmpeg stops on SIGTERM
// and finishes writing its output; one stuck in an uninterruptible read does
// not, and SIGKILL is the only thing that ends it.
const RENDITION_KILL_GRACE_MS = 10_000;

// Minutes reads better in the log and the .failed marker for an encode; a
// probe's limit is under one, and "0 min" would say nothing.
const describeLimit = (ms) => (ms >= 60_000
  ? `${Math.round(ms / 60_000)} min`
  : `${Math.round(ms / 1000)} s`);

// How much of each end of a child's stderr is kept, in characters.
const STDERR_KEEP = 4000;

// ffmpeg's own note in place of a repeated line, a different one for every count.
const REPEAT_NOTE = /^\s*Last message repeated \d+ times\s*$/;

// The last three different lines, each where it last appeared, so the one that
// ended the run is always kept. One line repeated would otherwise push out the
// line before it that says why.
function lastLines(text) {
  const lines = text.trim().split('\n').filter((line) => !REPEAT_NOTE.test(line));
  return [...new Set(lines.reverse())].slice(0, 3).reverse().join(' / ');
}

/**
 * Both ends of a stream of text, the middle dropped once it outgrows them.
 *
 * Whole lines only where something was dropped: the halves of two lines joined
 * at the cut would read as a line the child never printed.
 */
function keepEnds(size) {
  let head = '';
  let tail = '';
  let dropped = false;
  return {
    add(text) {
      const room = size - head.length;
      head += text.slice(0, room);
      const rest = tail + text.slice(room);
      if (rest.length > size) dropped = true;
      tail = rest.slice(-size);
    },
    text() {
      if (!dropped) return head + tail;
      const whole = tail.slice(tail.indexOf('\n') + 1);
      // A last line longer than the tail is all there is of the end.
      return head.slice(0, head.lastIndexOf('\n') + 1) + (whole || tail);
    },
  };
}

/**
 * Run a child process, resolving with its stdout. Rejects with its stderr, or
 * with "timed out after N min" when it ran past `timeoutMs`.
 *
 * @param {string} bin
 * @param {string[]} argv
 * @param {object} [opts]
 * @param {boolean} [opts.wantStdout]
 * @param {number|null} [opts.timeoutMs] - null for no limit
 * @param {(child: import('node:child_process').ChildProcess|null) => void} [opts.onChild]
 *   told the child when it starts and null when it ends, so the service's
 *   SIGINT handler can still kill the one running
 * @param {number} [opts.killGraceMs]
 */
function runChild(bin, argv, {
  wantStdout = false, timeoutMs = null, onChild = () => {}, killGraceMs = RENDITION_KILL_GRACE_MS,
} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, argv, { stdio: ['ignore', wantStdout ? 'pipe' : 'ignore', 'pipe'] });
    onChild(child);
    let out = '';
    const stderr = keepEnds(STDERR_KEEP);
    let timedOut = false;
    let limitTimer = null;
    let killTimer = null;
    const clearTimers = () => {
      if (limitTimer) clearTimeout(limitTimer);
      if (killTimer) clearTimeout(killTimer);
      limitTimer = null;
      killTimer = null;
    };

    if (timeoutMs != null) {
      limitTimer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        killTimer = setTimeout(() => child.kill('SIGKILL'), killGraceMs);
        // Must not be what keeps the process alive once the child has gone.
        killTimer.unref();
      }, timeoutMs);
    }

    if (wantStdout) child.stdout.on('data', (d) => { out += d.toString(); });
    // Bounded, since a failing encode can produce megabytes of the same line,
    // but both ends are kept: ffmpeg logs warnings as well, and enough of them
    // up front would otherwise crowd out the error that ended it.
    child.stderr.on('data', (d) => stderr.add(d.toString()));
    child.on('error', (err) => { clearTimers(); onChild(null); reject(err); });
    child.on('close', (code, signal) => {
      clearTimers();
      onChild(null);
      const name = path.basename(bin);
      // Checked before the exit code: a child that caught SIGTERM may exit 255
      // or even 0, and either way the reason it stopped was the limit.
      if (timedOut) return reject(new Error(`${name} timed out after ${describeLimit(timeoutMs)}`));
      if (code === 0) return resolve(out);
      return reject(new Error(signal
        ? `${name} killed by ${signal}`
        : `${name} exited ${code}: ${lastLines(stderr.text()) || 'no output'}`));
    });
  });
}

module.exports = { runChild, RENDITION_KILL_GRACE_MS };
