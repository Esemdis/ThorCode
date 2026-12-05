const rateLimit = require('express-rate-limit');
const { ipBucket } = require('./clientIp');

// Thin wrapper over express-rate-limit so callers only supply the numbers they
// care about and every limiter answers in the same { error } shape.
function rateLimiter({
  message = 'Too many requests, please try again later.',
  windowMs = 1 * 60 * 1000, // 1 minute
  max = 10,                 // requests per window, per IP
  // Per client by default: an IPv4 address, or an IPv6 /64 (see clientIp.js).
  keyGenerator = (req) => ipBucket(req.ip),
  // Count only requests that failed. For a login that is the whole point: the
  // budget is for wrong guesses, and a household signing in is not guessing.
  skipSuccessfulRequests = false,
  // With skipSuccessfulRequests, what counts as success. express-rate-limit's
  // default is any status below 400, so a 400 or a 500 would be charged as a
  // failure; a budget for wrong guesses wants only the status a wrong guess gets
  // (401 at login, 403 for the current password).
  requestWasSuccessful,
  // A route that must not admit it was limited (THO-808: "forgot password"
  // answers the same whether or not the address has an account) sends its own
  // answer instead of the 429, and turns the budget headers off, which would
  // otherwise say the same thing.
  handler,
  standardHeaders = true,
  // Requests this returns true for are neither counted nor limited.
  skip,
} = {}) {
  return rateLimit({
    windowMs,
    max,
    message: { error: message },
    // Tell the caller its budget and when the window rolls over, so a client
    // can back off deliberately instead of discovering the ceiling by hitting
    // it. Additive: the legacy X-RateLimit-* headers still go out too.
    standardHeaders,
    // Only the draft headers are switchable by `standardHeaders`; the legacy
    // X-RateLimit-* ones follow it here so turning them off means off.
    ...(standardHeaders === false && { legacyHeaders: false }),
    skipSuccessfulRequests,
    ...(requestWasSuccessful && { requestWasSuccessful }),
    keyGenerator,
    // express-rate-limit 8 greps every keyGenerator's source for `req.ip` and
    // logs ERR_ERL_KEY_GEN_IPV6 at error level once per limiter (24 lines at
    // every container start). The warning is false here: every key goes through
    // ipBucket, which already folds an IPv6 address to its /64 (clientIp.js).
    // The check reads source text, not behaviour, so it can't see that.
    validate: { keyGeneratorIpFallback: false },
    ...(handler && { handler }),
    ...(skip && { skip }),
  });
}

module.exports = {
  rateLimiter,
};
