## Agent pipeline guide

Rules for the agents that work tickets here. `README.md` says what the API is;
this says how to change it without breaking a deploy.

### Branches and deploys

- `main` auto-deploys: a push runs `.github/workflows/deploy.yml`, which pushes
  `ghcr.io/esemdis/thorcode:latest`, and Watchtower pulls it. Never push to
  `main`. Use a feature branch and a PR.
- The image build `needs` two jobs, `test` (`npx vitest run`) and `database`
  (`migrate deploy` into an empty Postgres 16, a drift check, then
  `vitest run test/integration`). **A red test on `main` blocks every deploy,**
  not just the one that broke it. Check the Actions tab before you assume your
  change is live.
- The `refs/heads/main` check on `deploy.yml`'s `build` job is all that keeps a
  branch from publishing `:latest`, and it only binds a branch that has it
  (THO-987). A branch can edit it: the credential agents push with is a GitHub
  App user token with the Workflows permission (the `workflow` scope, for a
  PAT), and a push changing `deploy.yml` was accepted. And a branch cut before
  the check (THO-563, b185eb3; 18 of 54 branches on 2026-11-12) still has the
  old file, so a manual run on it publishes old code with no edit at all.
  Don't touch `.github/workflows/` unless the ticket is about it, never start
  a manual run of `deploy.yml` on a branch, and never weaken that check or add
  `packages: write` elsewhere. The real guards are settings only the owner
  makes: first, no Workflows permission and no ability to run workflows
  (Actions: write) on agent credentials, both required; the stale branches
  deleted; then a main-only Environment holding the publish token, the build
  logging in with it, and only after that the package's Actions access set to
  Read (before it, Read stops every deploy); and Watchtower on a tag only that
  job moves. `.github/CODEOWNERS` asks for the owner's review once a branch
  rule requires it, which gates the merge, not the PR's run.
- The container boots with `npx prisma migrate deploy && node index.js`
  (`Dockerfile`), so a merged migration is applied to production the moment the
  image starts. A failed migration stops the API from starting.
- **A GitHub Actions billing block is not a failure.** It will keep
  happening, so it is not news. A job that never started because of the
  account's Actions billing (the run's annotation is about payments or a
  spending limit; it usually ends within a second or two with no logs) ran
  nothing. Don't investigate it, re-run it, file a ticket or comment about it,
  and don't count the default branch as red because of it. It is not a pass
  either: your local verify command is the gate, so quote its output in the PR
  and say CI was blocked by billing. A blocked run also built no image, so
  never report a merged change as deployed; say the deploy waits on CI.

### Verify

```sh
npm ci --no-audit --no-fund --loglevel=error && npm test 2>&1 | tail -n 60
```

This runs the unit tests only. Prisma is faked in `test/routeApp.js`, so they
need no database.

- **Never run `npm run test:integration`** in the agent sandbox: it needs a real
  Postgres. CI runs it. If a change touches database queries or the Prisma
  schema, the PR must say the integration tests were NOT run and must be run
  locally before merge.
- `npm ci` runs `prisma generate` as a postinstall, and its engine download can
  403 in the sandbox. That fails `npm ci` and so skips `npm test` in the `&&`
  chain. `npm ci --ignore-scripts` is acceptable, but the PR must say you used
  it. Without a generated client `utils/prismaAccessors.test.js` cannot load,
  so expect that file to fail there.

### Migrations

Any file under `prisma/migrations/` means the PR is never auto-merged. Say so
in the PR body, and say whether production rows could break the new constraint.
The CI drift check must pass: a schema change without a migration fails there.

### Consumers

- **concert-map** calls `/data/concerts`. **python-crohn** is the sync service:
  it signs in with `BACKEND_TOKEN`, a `SYSTEM` role JWT from
  `scripts/generate-service-token.js`, and posts scraped data back.
- **travel-bag** calls `/travel/*`. **wander** reads travel-bag's packing list
  and todos from `/travel/trips/:id/*` (`services/thorcode.js` there) with a
  user's own long-lived `USER` token.
- Before you change a response shape or remove a route, grep those repos for
  it. A change an API consumer needs states the merge order in the PR, and
  ThorCode goes first.

### Tests

- Add tests for new logic. A bug fix needs a test that fails before the fix.
- Name new helpers and module-level constants after your change, so they cannot
  clash with another open PR that edits the same test file.
- Vitest runs with `mockReset: true` (`vitest.config.js`): set mock
  implementations inside each test.

### Linear tickets

- **Reviews comment on the PR; they don't file tickets.** When you review a
  PR, yours or another agent's, every finding goes on that PR as a comment
  (inline when it points at a line), including follow-ups and problems you
  found outside the diff. Don't create a Linear ticket from a review; the
  owner decides what becomes one.
- **Tickets you file.** Set Linear's Priority (that is the severity) and the
  project when you create a ticket. "No priority" is not an answer: an estimate
  is enough, and the owner changes it. For a bug, Urgent is live data loss, a
  security hole, the service down or the default branch really red (not a CI
  job that died in a second or two with no logs); High is a wrong result a user
  will see soon; Medium is wrong but has a workaround; Low is cosmetic,
  internal or cleanup. For a feature or an improvement, rate how much it is
  wanted on the same scale. The project is the one that owns the repo being
  changed: Wander and route planner (wander, route-planner), Concert Finder
  (concert-map, ThorCode, python-crohn) or Travel Bag (travel-bag). A change in
  one project's repo that another project's ticket needs goes in the project
  that owns that repo, gets the `cross-project` label and links the ticket that
  needs it. Title it `<repo>: …`, or `<repo> + <repo>: …` when it spans two.
  Work outside these repos (the Munin dashboards) has no project.

## PR review states

<!-- pr-review-states v1: the same text in every repo. Change all seven together. -->

How any agent or session tells where a PR stands. It applies to scheduled
tasks, interactive sessions and reviewers alike.

An open PR carries **exactly one** `review:` label once it is ready. A draft
with no `review:` label is still being built: leave it alone.

| Label | Meaning | Draft? | Set by |
|---|---|---|---|
| `review:needed` | Ready, waiting for a reviewer | no | the author |
| `review:running` | A reviewer is on it: don't review, push or merge | no | the reviewer |
| `review:passed` | Reviewed clean on the latest commit | no | the reviewer |
| `review:failed` | Blocking findings, or a question for the owner | yes | the reviewer |

Extra labels: `ready-to-merge` (beside `review:passed`: clean, but the owner has
to merge it), `needs-human` (three failed rounds) and `hold` (set by the owner).
Agents never push to, review or merge a PR with `needs-human` or `hold`.

1. **The review is the proof; the label is the quick view.** `review:passed`
   counts only if every required reviewer has a review on the current head
   commit that says `Verdict: OK`. If the label and the reviews disagree, treat
   the PR as `review:needed`.
2. **A push makes an earlier verdict stale.** Whoever pushes removes
   `review:passed` or `review:failed` and sets `review:needed`, or turns the PR
   into a draft with no `review:` label if the work continues.
3. **Claim before you review.** Swap `review:needed` for `review:running` and
   comment `🤖 Reviewing <head sha> since <UTC time>`, with
   `<!-- claude-reviewing:<head sha>:<UTC time> -->` in it. A claim older than
   3 hours, or for another commit, is dead: take over with a new claim. If you
   stop without a verdict, put `review:needed` back. A session that reviews its
   own draft before handing it over needs no claim.
4. **Post each review as a PR review** (event COMMENT), not a plain comment:
   - first line `🤖 Review (<role>, <model>)`. The role is `general` for an
     ordinary PR. Auth, money, planner logic, untrusted input, concurrency, a
     migration or several repos need two reviewers: `correctness` and
     `security-tests`;
   - each finding with file and line, marked **[blocking]** (a bug, a security
     hole, an unmet criterion, or a quality problem with a concrete cost) or
     **[nit]** (everything else). No other classes;
   - `Verdict: OK`, `Verdict: CHANGES NEEDED` or `Verdict: NEEDS CLARIFICATION`
     on its own line. Nits alone are `OK`;
   - `<!-- claude-review:<role>:<head sha> -->`, with the full commit sha.
5. **Label after the last reviewer is done.** All OK: `review:passed`. Otherwise
   turn the PR into a draft and set `review:failed`. The author never sets
   either one from their own reading of the code.
