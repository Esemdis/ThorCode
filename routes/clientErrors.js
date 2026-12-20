const express = require('express');
const { rateLimiter } = require('../utils/rateLimiter');
const { clientErrorReportFrom, clientErrorLogLine } = require('../utils/clientErrorReport');

// POST /client-errors (THO-922): concert-map reports an error it did not
// expect, and this writes it to the container log as one line.
//
// No auth: an error can happen before sign-in, on the login page itself, or
// because the session is broken. So the route is mounted in index.js ahead of
// the app-wide 10 MB JSON parser (body-parser skips a body that is already
// parsed, so a later, smaller limit would never apply) and guards itself:
// - a per-IP limit (an IPv6 /64, through rateLimiter), then one for all callers
//   together. That one bounds growth, it does not stop it: 100 reports per
//   quarter hour at the 8 KB cap is at most about 75 MB a day. Docker's
//   json-file driver keeps that forever unless the host sets `max-size` /
//   `max-file` log rotation, which is recommended (README);
// - its own body cap, a few KB, checked before anything is parsed;
// - only whitelisted fields, cut and redacted (utils/clientErrorReport.js).
// Neither headers nor the address are logged. The answer is an empty 204 (or a
// bare status), so the route reveals nothing and costs nothing to answer.

const CLIENT_ERRORS_BODY_LIMIT = '8kb';

const clientErrorsPerIp = rateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: 'Too many error reports.',
});

const CLIENT_ERRORS_ALL_KEY = 'client-errors-all';

const clientErrorsAll = rateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 100,
  keyGenerator: () => CLIENT_ERRORS_ALL_KEY,
  message: 'Too many error reports.',
});

const router = express.Router();

router.post(
  '/client-errors',
  clientErrorsPerIp,
  clientErrorsAll,
  // text/plain too: the browser sends that so the report is a CORS "simple"
  // request, with no preflight to fail first.
  express.json({ limit: CLIENT_ERRORS_BODY_LIMIT, type: ['application/json', 'text/plain'] }),
  (req, res) => {
    const report = clientErrorReportFrom(req.body);
    if (!report) return res.sendStatus(400);
    console.error(clientErrorLogLine(report));
    return res.sendStatus(204);
  },
);

// A body that is too big or not JSON ends here with its status alone. The
// app-wide handler would log the parser's error, and that message can quote
// the body.
router.use('/client-errors', (err, _req, res, _next) => {
  res.sendStatus(err?.status === 413 ? 413 : 400);
});

module.exports = router;
module.exports.CLIENT_ERRORS_BODY_LIMIT = CLIENT_ERRORS_BODY_LIMIT;
module.exports.CLIENT_ERRORS_ALL_KEY = CLIENT_ERRORS_ALL_KEY;
