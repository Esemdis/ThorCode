# node 24, matching the npm that writes package-lock.json here.
#
# This was node:20-slim, whose npm 10 refused the lock outright: vitest's bundled
# vite declared a peer of esbuild ^0.27||^0.28, tsx (since removed) depended on
# esbuild ~0.25.0, and those ranges are disjoint, so the tree needed a second
# nested copy. npm 11 left the peer unsatisfied and called it valid; npm 10
# called it a broken lock and `npm ci` exited 1. Every image build failed on that from 30 July, which is
# why the deployed container was still the one built on 26 July while the
# database moved four migrations ahead of it.
#
# Keep this in step with whatever writes the lock, or the same thing recurs
# silently — a failing build only shows up as an image that quietly stops
# changing. Node 20 is past end-of-life besides.
FROM node:24-slim

RUN apt-get update -y && apt-get install -y openssl curl gnupg && rm -rf /var/lib/apt/lists/*

# Doppler CLI. The container gets exactly one secret — DOPPLER_TOKEN, a
# read-only service token — and fetches DATABASE_URL, SCRAPER_TOKEN and the
# rest at boot, so a value lives in Doppler and nowhere else. Previously they
# were also typed into the Unraid container template, which is how ThorCode's
# SCRAPER_TOKEN and the scraper's drifted apart.
#
# Pinned on purpose. `install.sh` has no --version flag and always takes the
# latest, so an unrelated push to main could rebuild this image onto a CLI the
# code was never run against — the same silent-drift failure the node version
# comment above is about. Bump this deliberately.
RUN curl -sLf --retry 3 --tlsv1.2 --proto "=https" \
      'https://packages.doppler.com/public/cli/gpg.DE2A7741A397C129.key' \
      | gpg --dearmor -o /usr/share/keyrings/doppler-archive-keyring.gpg \
    && echo "deb [signed-by=/usr/share/keyrings/doppler-archive-keyring.gpg] https://packages.doppler.com/public/cli/deb/debian any-version main" \
      > /etc/apt/sources.list.d/doppler-cli.list \
    && apt-get update && apt-get install -y doppler=3.76.5 \
    && rm -rf /var/lib/apt/lists/* \
    && doppler --version

WORKDIR /app

# Copy manifests and schema first so dep install is cached separately from source changes
COPY package*.json ./
COPY prisma ./prisma/

# Production dependencies only: the image has no use for vitest, supertest or
# nodemon. The postinstall hook still runs `prisma generate`. `prisma` (the CLI)
# must stay in `dependencies`, because the CMD below runs `npx prisma migrate
# deploy` at boot; moving it to devDependencies would crash-loop the container.
RUN npm ci --omit=dev

COPY . .

# HOME has to be set and writable: uid 99 has no passwd entry in this image, so
# HOME would be `/`, `doppler run` could not create `/.doppler` and the container
# would not boot.
RUN mkdir -p /doppler /home/app && chown 99:100 /doppler /home/app
ENV HOME=/home/app

# Unraid's nobody:users, which owns its shares, so a compromised process is not
# root over the media archive. /app stays root-owned: nothing writes there.
USER 99:100

# Set here rather than left to Doppler, because it decides what a client is
# told when something breaks: outside production, every 500 — from index.js's
# handler and from apiResponse.fail — returns the raw error message, which for
# a database error names tables, columns, constraints and sometimes the values
# in them. Nothing in the repo set it, so whether the deployed API leaked those
# depended on a config nobody could see from here. After `npm ci`, so the image
# still installs exactly what the lock says.
ENV NODE_ENV=production

# Turns the scheduled jobs in utils/cron.js on (THO-974). They no longer start
# in every process, because dev and prd share one database and a workstation
# was sending a second copy of every digest. NODE_ENV above would do it, but
# the CMD runs under `doppler run`, which overwrites a variable that already
# exists: a prd config that set NODE_ENV to anything else would silently stop
# every job. Doppler holds no RUN_CRON, so this one reaches the process as set.
ENV RUN_CRON=1

EXPOSE 4000

# Liveness, not readiness: /livez answers from the process alone, so a database
# blip does not mark the container unhealthy. 127.0.0.1, not localhost, which
# may resolve to ::1. start-period covers the Doppler fetch and migrate deploy
# before the server listens. Shell form so ${PORT} expands; it only sees a PORT
# set in the container's own environment, not one Doppler injects into the CMD.
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 CMD curl -fsS -o /dev/null "http://127.0.0.1:${PORT:-4000}/livez" || exit 1

# Apply any pending migrations, then start.
#
# `migrate deploy`, never `db push`. This was `db push` from June, when
# migrations were gitignored and a container built from the repo therefore had
# none to deploy — push only needs the schema file, so it started the server and
# the problem looked solved.
#
# What it actually does is force the database to match schema.prisma, with no
# notion of a migration and no memory of what has already been applied. That is
# a no-op exactly as long as the image and the database agree, which is why it
# was quiet for seven weeks. The first image to lag behind tried to delete
# everything in the database that its older schema did not mention: seven Trip
# columns and the whole TripPlace table, fourteen rows of a real trip. It
# refused without --accept-data-loss, exited non-zero, and the `&&` below meant
# the API never started — a container dying on boot, which is the good outcome
# here only because push happened to ask first.
#
# The `&&` is deliberate: a failed migration should stop the server, not leave
# it serving requests against a schema it does not match.
# Wrapped in `doppler run` so migrate deploy and the server both see the same
# injected secrets — prisma reads DATABASE_URL from the environment, so the
# wrapper has to be outside the `&&`, not inside it.
#
# --fallback is what keeps boot from depending on the WAN: doppler run fetches
# over the network at process start, and without a fallback a Doppler outage
# becomes a container that will not start. It writes an encrypted copy after
# each successful fetch and reads it only when the API is unreachable. Map
# /doppler to a host path on Unraid or the file dies with the container.
#
# `exec` replaces the shell with node, so the SIGTERM from `docker stop` reaches
# it (utils/shutdown.js) instead of stopping at `sh`, which does not forward it.
CMD ["doppler", "run", "--fallback", "/doppler/fallback.json", "--", "sh", "-c", "npx prisma migrate deploy && exec node index.js"]
