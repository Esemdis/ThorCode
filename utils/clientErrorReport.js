/**
 * What a browser's error report may put in the log (THO-922).
 *
 * concert-map posts one of these to POST /client-errors when it hits an error
 * it did not expect, so a render error in a deployed build reaches someone who
 * can read `docker logs`. The route takes reports without a token (an error
 * can happen before sign-in, or because of it), so nothing in the body is
 * trusted: only the fields below are kept, each is cut to a fixed length, and
 * anything that looks like a token, a password-ish query value or an email
 * address is replaced before the line is written. The client strips these
 * too; this is the side that cannot be skipped.
 *
 * The result is written as one JSON line, so a newline in a message cannot
 * forge a second log line.
 */

// Cut lengths, in characters. A minified stack frame is ~80 characters, so the
// stack keeps the top 40 or so frames, which is where the cause is.
const CLIENT_ERROR_LIMITS = Object.freeze({
  kind: 20,
  name: 80,
  message: 500,
  stack: 4000,
  componentStack: 2000,
  where: 300,
  view: 200,
});

const CLIENT_ERROR_KINDS = new Set(['render', 'error', 'rejection']);

// A JWT: three base64url segments, the first two starting `eyJ` ("{"").
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g;
const AUTH_SCHEME_PATTERN = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/gi;
// Unicode letters and digits on both sides: an ASCII-only class left the
// non-ASCII part of `zoë.x+1@…` in the log.
const EMAIL_PATTERN = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu;
// A URL's query and fragment can hold anything (a reset token, an OAuth code,
// a share token): keep the address, drop what follows `?` or `#`.
const URL_QUERY_PATTERN = /(\bhttps?:\/\/[^\s?#)'"`]*)[?#][^\s)'"`]*/gi;
// The same for a query on a relative path, named by the keys that matter.
const SECRET_PARAM_PATTERN = /([?&;](?:token|access_token|refresh_token|id_token|code|state|key|api_key|password|secret|email|sig|signature)=)[^\s&#)'"`]*/gi;
// Any opaque run long enough to be a key or share token. Minified identifiers,
// asset hashes and line numbers are all far shorter.
const LONG_OPAQUE_PATTERN = /[A-Za-z0-9_-]{32,}/g;

/** Replace everything in `text` that could be a credential or an address. */
function redactClientErrorText(text) {
  return text
    .replace(JWT_PATTERN, '[token]')
    .replace(AUTH_SCHEME_PATTERN, '$1 [token]')
    .replace(EMAIL_PATTERN, '[email]')
    .replace(URL_QUERY_PATTERN, '$1?[redacted]')
    .replace(SECRET_PARAM_PATTERN, '$1[redacted]')
    .replace(LONG_OPAQUE_PATTERN, '[token]');
}

/**
 * A string field: cut to twice its limit, redacted, then cut to the limit.
 * The first cut bounds the regex work an 8 KB body can cost; the margin means
 * a token that straddles the final cut is still whole when it is redacted.
 */
function cleanClientErrorString(value, max) {
  if (typeof value !== 'string' || value === '') return undefined;
  const redacted = redactClientErrorText(value.slice(0, max * 2));
  return redacted.length > max ? `${redacted.slice(0, max)}…` : redacted;
}

/**
 * The view as a path alone: no origin, query or fragment, and any segment that
 * could be a share or reset token (`/album/<token>`) replaced.
 */
function cleanClientErrorView(value) {
  if (typeof value !== 'string' || value === '') return undefined;
  let path = value.replace(/^https?:\/\/[^/]*/i, '').split(/[?#]/)[0];
  if (!path.startsWith('/')) path = `/${path}`;
  path = path
    .split('/')
    .map((segment) => (segment.length >= 16 || /@/.test(segment) ? ':redacted' : segment))
    .join('/');
  return cleanClientErrorString(path, CLIENT_ERROR_LIMITS.view);
}

/** A git commit, or `unknown` for anything that is not one. */
function cleanClientErrorCommit(value) {
  return typeof value === 'string' && /^[0-9a-f]{7,40}$/i.test(value) ? value.toLowerCase() : 'unknown';
}

/**
 * The report to log, built from the whitelisted fields of an untrusted body.
 * Returns null for a body that is not a report at all (not an object, or with
 * neither a message nor a stack), which the route answers 400 without logging.
 *
 * @param {unknown} body
 * @returns {object|null}
 */
function clientErrorReportFrom(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const message = cleanClientErrorString(body.message, CLIENT_ERROR_LIMITS.message);
  const stack = cleanClientErrorString(body.stack, CLIENT_ERROR_LIMITS.stack);
  if (!message && !stack) return null;
  const report = {
    kind: CLIENT_ERROR_KINDS.has(body.kind) ? body.kind : 'unknown',
    name: cleanClientErrorString(body.name, CLIENT_ERROR_LIMITS.name),
    message,
    stack,
    componentStack: cleanClientErrorString(body.componentStack, CLIENT_ERROR_LIMITS.componentStack),
    where: cleanClientErrorString(body.where, CLIENT_ERROR_LIMITS.where),
    view: cleanClientErrorView(body.view),
    commit: cleanClientErrorCommit(body.commit),
  };
  // JSON.stringify drops undefined, so an absent field is absent from the line.
  return report;
}

/** The one log line for a report. */
function clientErrorLogLine(report, now = new Date()) {
  return `[client-error] ${JSON.stringify({ at: now.toISOString(), ...report })}`;
}

module.exports = {
  CLIENT_ERROR_LIMITS,
  redactClientErrorText,
  cleanClientErrorView,
  clientErrorReportFrom,
  clientErrorLogLine,
};
