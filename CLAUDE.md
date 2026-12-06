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

### PR review labels

- **PR review labels, in every session.** Interactive sessions, full-send,
  `/code-review` and the scheduled tasks all label PRs the same way, so the
  owner can say "merge everything that's passed review", "fix all failed
  reviews" or "review everything that hasn't been reviewed" in any session.
  An open PR carries exactly one of:
  - `review:needed` (FBCA04): waiting for a review of its current head.
  - `review:passed` (0E8A16): reviewed clean on its current head.
  - `review:failed` (D93F0B): a blocking finding or an open question; the PR
    is a draft.

  `ready-to-merge` goes beside `review:passed` when the PR has a database
  migration. `needs-human` and `hold` are the owner's to clear: leave those PRs
  alone. Create a missing label with the colour above. An old
  `review:changes-needed` counts as `review:failed`.

  A review you post on a PR is a COMMENT review that ends with `Verdict: OK`,
  `Verdict: CHANGES NEEDED` or `Verdict: NEEDS CLARIFICATION`, and on its last
  line `<!-- claude-review:<role>:<head sha> -->`. Then set the label: OK gives
  `review:passed`, anything else gives `review:failed` and a draft. Remove the
  other two. A push to a PR's branch makes the verdict stale, so the session
  that pushes swaps `review:passed` or `review:failed` for `review:needed`.

  What the owner's phrases mean:
  - **"Merge everything that's passed review"**: open, non-draft PRs labelled
    `review:passed` whose `Verdict: OK` marker names the current head sha, in
    a repo whose default branch is green. The one exception is a PR that fixes
    that red default branch: merge it first when its own CI shows every job
    that fails on the default branch green. Merge each one with a squash
    through the PR. Check the default branch's CI on the merge commit before the next
    merge in that repo. If the marker names an older sha, the label is stale:
    review the PR again instead. List the PRs labelled `ready-to-merge`
    (migrations) and merge them only after the owner says yes in the same
    conversation.
  - **"Fix all failed reviews"**: open PRs labelled `review:failed`. Fix the
    blocking findings of the latest review on the PR's own branch, verify,
    mark the PR ready and swap the label to `review:needed`. If Linear has an
    open "fix review findings on PR #n" ticket, comment the new head sha on it
    and move it to Done, so the build agent doesn't redo the fix.
  - **"Review everything that hasn't been reviewed"**: open, non-draft PRs
    labelled `review:needed`, plus PRs with none of the three labels and no
    `claude-review:` marker for their head sha.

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
