const express = require("express");
const cors = require('cors');
const dotenv = require("dotenv").config();
const { startCronJobs } = require("./utils/cron");
const {
  archiveStatus, archiveWarning, unwritableCaches, cacheWarning,
} = require("./utils/mediaHealth");
const { closeOnSigterm } = require("./utils/shutdown");
const app = express();
const port = process.env.PORT || 4000;

app.set('trust proxy', 1);

app.use(cors());
// Public and unauthenticated: keep it ahead of every authed mount (THO-1117).
app.use(require("./routes/liveness"));
// Browser error reports (THO-922): public too, and ahead of the 10 MB parser
// below, so its own few-KB body cap is the one that applies.
app.use(require("./routes/clientErrors"));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use("/users", require("./routes/users"));
app.use("/data/concerts", require("./routes/data/concerts"))
app.use("/data/concerts", require("./routes/data/notifications"))
app.use("/data/concerts", require("./routes/data/followChecks"))
app.use("/data/concerts", require("./routes/data/playlists"))
app.use("/data/concerts", require("./routes/data/media"))
app.use("/data/concerts", require("./routes/data/health"))
app.use("/data/cities", require("./routes/data/cities"))
app.use("/oauth/spotify", require("./routes/oauth/spotify"));
app.use("/oauth/tidal", require("./routes/oauth/tidal"));
// Every /travel/* route, read or write, passes the limiter first.
app.use("/travel", require("./middlewares/travelLimits"));
app.use("/travel/trips", require("./routes/travel/trips"));
app.use("/travel/trips/:tripId/items", require("./routes/travel/tripItems"));
app.use("/travel/trips/:tripId/todos", require("./routes/travel/tripTodos"));
app.use("/travel/trips/:tripId/weather-verdict", require("./routes/travel/weatherVerdict"));
app.use("/travel/trips/:tripId/reviews", require("./routes/travel/reviews"));
app.use("/travel/trips/:tripId/trip-review", require("./routes/travel/tripReview"));
app.use("/travel/reviews", require("./routes/travel/allReviews"));
app.use("/travel/gear", require("./routes/travel/gear"));
app.use("/travel/wishlist", require("./routes/travel/wishlist"));
app.use("/travel/loadouts", require("./routes/travel/loadouts"));
// Anything that escapes a route: utils/errorHandler.js says what it answers
// and what it may log.
app.use(require("./utils/errorHandler").errorHandler);

// Logged through logFieldsFor, so an axios error's Authorization header never reaches the log (THO-1008).
const { onUnhandledRejection, onUncaughtException } = require('./utils/processHandlers');

process.on('unhandledRejection', onUnhandledRejection);
process.on('uncaughtException', onUncaughtException);

const server = app.listen(port, async () => {
  console.log(`ThorCode API listening on port ${port}`);
  startCronJobs();
  // Said once, at the only moment anyone is reading this log on purpose. Not
  // fatal: this process also serves the travel app, and an SMB share that is
  // slow to come back after a host reboot is a normal morning — exiting would
  // turn a degraded gallery into an outage of everything.
  const archive = await archiveStatus();
  const warning = archiveWarning(archive);
  if (warning) console.warn(warning);
  // Only once the archive can be read: until then the line above is the thing
  // to fix, and an unmounted share has no cache folders to ask about.
  const cacheProblem = archive.readable ? cacheWarning(await unwritableCaches()) : null;
  if (cacheProblem) console.warn(cacheProblem);
});

// Node ends any request that has not finished arriving within five minutes
// (requestTimeout's default), and it counts a body that is still streaming in:
// a live upload gets a 408 mid-file. The upload dialog sends a clip over 256 MB
// on its own, and a 1 GB phone clip over a 20 Mbit/s uplink takes about seven
// minutes, so the default refused exactly the files the archive exists for.
// Two hours covers a 2 GB clip down to about 2.4 Mbit/s. A client that stalls
// rather than crawls is still cut off by the reverse proxy, whose timeouts run
// between reads (see the runbook's proxy section), not across the whole body.
server.requestTimeout = 2 * 60 * 60 * 1000;

closeOnSigterm(server);
