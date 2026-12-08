const express = require('express');

// Liveness only, for Docker's HEALTHCHECK (THO-1117): it answers from the
// process alone, with no auth, no database and no rate limiter. Readiness is
// the admin-only /data/concerts/health. A database blip must not mark the
// container unhealthy, and the body is fixed so a public route reveals nothing.
const router = express.Router();

router.get('/livez', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.status(200).json({ status: 'ok' });
});

module.exports = router;
