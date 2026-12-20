# ThorCode

The Express API behind two personal apps:

- **[concert-map](https://github.com/esemdis/concert-map)** tracks bands, their upcoming shows, the shows you went to, and the photos and videos from them.
- **travel-bag** plans trips: places, day routes, packing, gear and reviews.

The API runs as one Node process against Postgres through Prisma. One other service does work for it:

- **[python-crohn](https://github.com/esemdis/python-crohn)** scrapes concerts from Songkick and Bandsintown, and fetches setlists and weather. It posts the results back here.

## What is in it

| Area | Mounted at | Code |
| --- | --- | --- |
| Accounts | `/users` | `routes/users.js`. Covers login, settings, email change, changing the password while signed in and deleting the account (`utils/accountDeletion.js`, which also clears the account's Travel Bag data and archive folder). Sign-up is closed: `POST /users/register` always answers 403, and accounts are made with `scripts/create-user.js` (below). Email verification goes through Resend. |
| Bands and concerts | `/data/concerts` | `routes/data/bands/`. Covers ingest from the scraper, search, band pages, setlists and admin. |
| Wishlists and attendance | `/data/concerts` | `routes/data/wishlists/`. Covers wishlists, the shows you went to and the ones you missed, and the ICS calendar feed. The attendance list gives each band's setlist as a song count and a link; a card's songs come from `GET /wishlists/:id/attendance/setlists?concert_ids=…` when it is opened (THO-967). `GET /data/concerts/nearby` (`routes/data/concertsNearby.js`) lists the caller's wishlist shows within a radius of a point on some dates, for wander's trip page (THO-667). |
| Notifications | `/data/concerts` | `routes/data/notifications.js` handles subscriptions to a band, a city or a festival. New shows go to the wishlist's Discord webhook as the scraper reports them, and a daily email digest goes out by cron. |
| Photo and video archive | `/data/concerts` | `routes/data/media/`. Covers upload, tagging, 12-hour share links to one file, 7-day share links to a whole night or to its picks (`/album-shares`) and byte serving. See [docs/concert-media-runbook.md](docs/concert-media-runbook.md). |
| Setlist playlists | `/data/concerts`, `/oauth/spotify`, `/oauth/tidal` | `routes/data/playlists.js` builds a Spotify or Tidal playlist from a night's setlists, on whichever the user chose in Settings. |
| Cities | `/data/cities` | City list, and weather written in bulk by the sync service. |
| Health | `/data/concerts/health`, `/livez` | `GET /livez` is public, answers `{"status":"ok"}` from the process alone and is what the Dockerfile's HEALTHCHECK calls (THO-1117). `/data/concerts/health` is how much work each nightly job has waiting, for the admin panel. `/data/concerts/scraper-health` proxies the sync service's own `/sync-history` next to it — per band and source, when Songkick and Bandsintown last worked, what changed and anything that looks wrong. Separate from `/health` because it depends on another host being up, and a sync service that is down must not take the local counts with it. |
| Browser error reports | `/client-errors` | `routes/clientErrors.js` (THO-922). `POST /client-errors` is public: concert-map sends an error it did not expect (message, stack, view path, build commit) and it is written to the container log as one `[client-error] {…}` JSON line, so `docker logs thorcode 2>&1 \| grep client-error` lists them. Rate limited to 20 per IP and 100 overall per 15 minutes, body capped at 8 KB, fields whitelisted, cut and stripped of tokens and email addresses (`utils/clientErrorReport.js`); headers and the caller's address are never logged. Answers an empty 204. Stacks are minified: concert-map builds no source maps yet. The overall limit bounds the log's growth (at most about 75 MB a day) but does not stop it, so set log rotation on the host (Docker's json-file `max-size` / `max-file`). |
| Travel | `/travel/*` | `routes/travel/`. Covers trips, todos, gear, loadouts, reviews, a wishlist and a Gemini weather verdict. Places, day plans, budgets and expenses are wander's, which reads the packing list from here. |

Auth is a JWT in `Authorization: Bearer`. Roles are `USER`, `ADMIN` and `SYSTEM`. `SYSTEM` is the role of the machine user the sync service signs in as. `scripts/generate-service-token.js` mints its token. A password reset or change ends the account's login tokens (the ones `/users/login` hands out) but leaves service and other long-lived tokens working; `auth/loginRevocation.js` says why.
With `--wander` it mints the token wander holds instead: a USER token with `scope: 'wander'` that `auth/verifyJWT.js` lets through only on wander's calls (`auth/tokenScopes.js`) and refuses with 403 everywhere else.
Every minted token lasts 365 days (`--days N` for another length) and has a `ServiceToken` row whose id is the token's `jti`. `node scripts/service-tokens.js list [--all]` lists them, and `withdraw <jti>` ends one within a minute without changing `JWT_SECRET` or touching any other session (`auth/serviceTokens.js`). A token with neither `jti` nor `exp`, which is what the script minted before THO-1016, is refused: mint a new one.

Nobody can sign themselves up. To make an account, including the first one on an empty database:

```bash
node scripts/create-user.js --email someone@example.com               # a USER; prints a generated password once
node scripts/create-user.js --email you@example.com --role ADMIN
```

In the running container the database URL comes from Doppler, so wrap it: `docker exec -it <container> doppler run -- node scripts/create-user.js --email …`. The account gets its wishlist in the same write. `utils/accounts.js` says why sign-up was closed and holds what the script decides.

`utils/cron.js` runs these jobs in-process:

| Job | When |
| --- | --- |
| Ticket alerts for followed shows | every 5 minutes |
| Notification digest | 09:00 |
| Weekly recap to Discord | Mondays 09:00 |
| Spotify artist matching and photo warming | 04:00 |
| Songkick/Bandsintown source URL backfill | 05:00 |
| Setlist backfill for attended shows | 06:00 |
| Expired email codes and password reset links cleanup | hourly |

Each schedule except the hourly cleanups can be overridden with a `*_CRON` variable.

They run only where `NODE_ENV=production` or `RUN_CRON=1`, and `RUN_CRON=0` keeps them off anywhere. The image sets `RUN_CRON=1`. The server logs one line at boot saying whether they are on and why (THO-974).

Video renditions are made by a separate container in `services/rendition/`, which has its own [README](services/rendition/README.md).

## Running it

Secrets live in Doppler. With the Doppler CLI logged in:

```bash
npm install          # also runs prisma generate
npm run dev          # doppler run -c dev -- nodemon index.js, on port 4000
```

`npm run dev` connects to the dev database in Doppler, which holds real data: it is the same Postgres production uses. So a local server starts none of the scheduled jobs, and logs `[cron] Scheduled jobs are off` at boot; otherwise it would send a second copy of every digest and alert. To run them locally anyway, set `RUN_CRON=1`, knowing they act on production rows. `npm run prd` starts none either, unless the prd config sets `NODE_ENV=production`.

To run without Doppler, copy `.env_example` to `.env`, fill it in, and run `npm start`. The variables you need:

- **Always:** `DATABASE_URL` and `JWT_SECRET`.
- **For anything that builds a link back to the API**, such as media, calendar feeds or OAuth: `CALLBACK_URL`.
- **For the archive:** `MEDIA_ROOT` and `MEDIA_URL_SECRET`.

Every other variable switches on one integration. When one is missing, that integration fails and the rest keep working. Redis is optional too: without `REDIS_URL` (or the Upstash REST pair) caching is off, and the server says so at boot.

### Database

The schema is `prisma/schema.prisma`. Changes go in as migrations under `prisma/migrations/`:

```bash
npx prisma migrate deploy   # build an empty database, or apply what is new
```

`npm run db:migrate` and `npm run db:migrate:prd` run the same command through Doppler's dev and prd configs. The container runs `migrate deploy` on every boot before it starts the server. Never use `db push`; the Dockerfile explains why.

## Tests

```bash
npm test                    # every route and util test, with Prisma faked (test/routeApp.js)
npm run test:integration    # against a real Postgres at INTEGRATION_DATABASE_URL
```

Point the integration tests at a throwaway database, because they write to it.

## Deploying

A push to `main` triggers `.github/workflows/deploy.yml`. The workflow runs three jobs:

1. It runs the unit suite.
2. It builds a Postgres 16 database from the migrations and checks that it matches `schema.prisma` exactly. Then it runs the integration tests against that database.
3. It builds the image and pushes it as `ghcr.io/esemdis/thorcode:latest` and `ghcr.io/esemdis/thorcode:<commit sha>`. This job runs only if both earlier jobs passed.

When a migration fails at boot and the API will not start, the [deploy runbook](docs/deploy-runbook.md) says how to resolve it and go back to an earlier `:<sha>` image.

The container gets one secret, `DOPPLER_TOKEN`, and fetches the rest from Doppler at boot. The [media runbook](docs/concert-media-runbook.md) covers the Unraid template, the reverse proxy and the offsite backup.
