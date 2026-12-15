# PrimePoker: Private Poker League

PrimePoker manages an in-person Texas Hold'em league: accounts, groups, game nights, attendance, tournament results, points and leaderboards. The league part has no virtual table, betting, payments or real-money gambling. The separate **Training Center** lets members practice poker variants with free *Practice Coins* (play money without any value; no purchases, no payouts) and never touches league data.

## Architecture

Everything runs on **Cloudflare Pages** with one **D1** database:

- **Website:** a static Next.js export (`out/`) using hash routes.
- **API:** `functions/api/[[path]].ts` is a Pages Function that answers `/api/*` on the same address as the site (no CORS, no extra configuration).
- **Data:** all accounts, groups, events and results live as **one JSON document in one D1 row** (`src/server/d1-store.ts`), so they are available from every device. Every write checks the version it read, so simultaneous edits cannot overwrite each other; a conflicting request is simply run again. The table is created automatically on first use.
- **Shared rules:** `src/lib/domain.ts` is the single implementation of all business rules and permission checks. The browser only displays data; the function runs the rules for the authenticated user.

## Training Center

A separate main tab (`#/training`) for practicing with **Practice Coins**. It never reads or writes groups, results, points or leaderboards, and stacks exist only for the time you sit at a table.

- **Practice vs. Bots** (runs entirely in the browser): No-Limit Hold'em, Pot-Limit Omaha, Limit Hold'em, Short Deck (6+) and Five-Card Draw; 2 to 10 players; starting stack 1,000 to 10,000 (steps of 500, default 5,000; blinds are 1% / 0.5% of it); Easy / Medium / Hard bots; optional training mode (hand strength, equity, pot odds); rebuy / restart on bankruptcy.
- **Live PvP** (real players): open-table lobby, 2 to 10 seats, fixed 5,000 coins, blinds 25/50, 30 s turn timer with auto check/fold, sit-out, 60 s seat hold after a disconnect, automatic start from two players, table chat and emotes. The game runs in a Cloudflare Durable Object per table; shuffling, dealing, move validation and pots happen only there, and every client receives only its own hole cards.
- **Friends and invitations:** add friends by their PrimePoker username (they accept or ignore), see who is online, and invite a friend to your table with one click. The invitation appears as a popup anywhere in the app (with a short sound); with notifications turned on it also reaches a closed browser as a Web Push. Friends, requests and invitations live in the training Worker (one Durable Object per user), not in the league data.
- **Private tables and codes:** every table has a 6-character code (shown in the table header, click to copy). Tables can be created as *private*: they are not listed and can only be entered with the code or an invitation; this is enforced by the Worker when the WebSocket connects. Anyone can type a code under "Join with a code".
- **Ranked tournaments:** ten ranks per poker variant (rank 1 "Training" is played against bots and mastered in a few tournaments; ranks 2 to 10 are Sit&Go tournaments for 3 to 6 real players). The rating changes with the finishing place (Elo between all finishers, promotion shield, demotion margin); the numbers come from a pacing simulation (`src/lib/poker/ranked.ts`). The ranking service is one Durable Object (`Ranked`).
- **Ratings and pictures at the table:** every human seat shows rank, rating and profile picture of that table's variant. Pictures are uploaded on the Account page: the browser crops to a square and shrinks to 128 px JPEG, the server accepts only real JPEG/PNG/WebP (checked by magic bytes, max 40 KB), stores it in the `Ranked` Durable Object (no R2 needed) and serves it publicly under `/api/training/avatar/<id>?v=<version>`, cached for good per version. Three different players reporting a picture hide it automatically.
- **Rules engine** (`src/lib/poker/`): one variant-agnostic table engine plus one entry per variant in `variants.ts`, shared by the bots (browser) and the live tables (server). Adding a variant means adding one object to `VARIANTS`.

Short Deck uses the common ranking (flush beats full house, three of a kind beats a straight, A-6-7-8-9 is the lowest straight) and a button ante of one big blind.

## Features

- Log in / create account. Passwords are stored only as salted PBKDF2 hashes; sessions use random tokens of which only a hash is stored; repeated failed logins lock the account for 10 minutes.
- Groups with members. Admins add existing accounts by username. Adding someone never makes them admin.
- Roles per group: an admin of one group is just a stranger in another. Admins edit the group, add/remove members, grant or remove admin rights, manage events and enter or correct results. A group always keeps at least one admin. Members can view everything in their groups, answer event invitations for themselves and leave.
- Private groups: users only receive the groups they belong to and the accounts of their group mates.
- Events with date, location, registration deadline and participant limit; Going / Maybe / Declined; the limit can never be exceeded.
- Results for 4 to 7 players with a confirmation screen, finalized once per event, correctable by admins without double counting. Attendance never awards points.
- Leaderboard, history with date filter, statistics and a points-over-time chart.

Scoring (one central function, `src/lib/scoring.ts`; points are stored per result when finalized):

| Players | 1st | 2nd | 3rd | 4th | 5th | 6th | 7th |
| ------- | --- | --- | --- | --- | --- | --- | --- |
| 4 | 10 | 6 | 3 | 1 | | | |
| 5 | 12 | 8 | 5 | 2 | 0 | | |
| 6 | 15 | 10 | 6 | 3 | 1 | 0 | |
| 7 | 18 | 12 | 8 | 4 | 2 | 1 | 0 |

## Known limits

- No email, so there is **no password reset or email verification**. A forgotten password cannot be recovered; the owner of the Cloudflare account would have to edit the stored document in D1.
- The whole league is one JSON value (D1 row limit: 2 MB). That is plenty for many hundreds of game nights; very large leagues would need a database.
- The session token is kept in the browser's `localStorage`.
- No in-app notifications or invitation links: admins add people by username.

## Deploy to Cloudflare Pages

Requires Node.js 20.9+ and a free Cloudflare account.

```powershell
npm ci
npx wrangler login
npx wrangler d1 create felt-db
```

The last command prints a `database_id`. Paste it into [wrangler.toml](wrangler.toml) (replacing `REPLACE_WITH_YOUR_DATABASE_ID`), then:

```powershell
npx wrangler pages project create felt-poker --production-branch=main   # once
npm run deploy
```

`npm run deploy` builds the website and uploads it together with the function. Wrangler prints the address (`https://felt-poker.pages.dev`). Open it, create an account and start your first group. A custom domain can be added in the Cloudflare dashboard (Workers & Pages → felt-poker → Custom domains).

The `DB` binding comes from `wrangler.toml`, so it does not have to be set in the dashboard.

### Automatic deploys

Either connect the repository in the Cloudflare dashboard (Workers & Pages → Create → Pages → Connect to Git) with build command `npm run build` and output directory `out`, or use the workflow in `.github/workflows/main.yml`, which runs the tests and deploys on every push to `main`. For the workflow add two repository secrets (Settings → Secrets and variables → Actions):

- `CLOUDFLARE_API_TOKEN`: an API token with the permission *Cloudflare Pages: Edit*.
- `CLOUDFLARE_ACCOUNT_ID`: shown in the Cloudflare dashboard.

Use only one of the two, otherwise every push deploys twice.

## Local development

```powershell
npm run build && npm run pages:dev   # site + API on http://localhost:8788 with a local D1 database
```

For live reload while editing the website, copy `.dev.vars.example` to `.dev.vars`, keep `npm run pages:dev` running and start `npm run dev` (http://localhost:3000, talks to the API on port 8788).

## Deploy the Training Center (live tables)

Live tables need a second Cloudflare resource, because Pages Functions cannot host Durable Objects. Bot practice needs nothing and works without this.

```powershell
# 1. A random shared secret (the Pages project signs tickets with it, the Worker verifies them)
$secret = [guid]::NewGuid().ToString("N") + [guid]::NewGuid().ToString("N")

# 2. Deploy the Worker with its two Durable Object classes (migration v1 is in worker/wrangler.toml)
npm run worker:deploy
$secret | npx wrangler secret put TRAINING_SECRET --config worker/wrangler.toml

# 3. Give the Pages project the same secret, then deploy it (wrangler.toml already has the TRAINING service binding)
$secret | npx wrangler pages secret put TRAINING_SECRET --project-name=felt-poker
npm run deploy
```

Deploy the Worker before the first Pages deploy (the service binding needs it to exist). The Worker has `workers_dev = false`, so it is not reachable from the internet: only the Pages project reaches it through the binding. Durable Objects on the free plan use SQLite storage, which is what the migration requests. The GitHub workflow deploys the Worker before the website; the `TRAINING_SECRET` secrets are set once as above, not in GitHub.

Until the Worker is deployed, the live lobby shows "Live tables are not set up" and everything else keeps working.

### Notifications for closed browsers (optional)

Without this step invitations still pop up while the app is open. For notifications when the browser is closed, generate a VAPID key pair once:

```powershell
npm run vapid          # prints VAPID_PUBLIC_KEY and VAPID_PRIVATE_JWK
```

Put the public key under `[vars]` in `worker/wrangler.toml` (`VAPID_PUBLIC_KEY = "..."`), store the private key as a secret (`npx wrangler secret put VAPID_PRIVATE_JWK --config worker/wrangler.toml`, paste the JSON) and redeploy the Worker. Players then turn notifications on under **Training Center → Friends → Notify me about invitations**. The push itself carries no text: the service worker (`public/sw.js`) asks the API what to show, using a key that belongs to its subscription. On iPhone, notifications work only after adding the site to the Home Screen. The Worker only talks to the push services of Google, Mozilla, Apple and Microsoft.

## Test live tables locally

You need three terminals and **two separate browser sessions with different accounts**: the login token lives in `localStorage`, which all tabs of one browser profile share, so two tabs in the same profile are the same player. Use a normal window plus a private window, or two different browsers (or two Chrome profiles).

```powershell
# worker/.dev.vars (git-ignored):   TRAINING_SECRET=local-dev-secret
npm run worker:dev                                    # Worker + Durable Objects on :8790
npm run build
npx wrangler pages dev --port 8788 --service TRAINING=primepoker-training --binding TRAINING_SECRET=local-dev-secret
```

Open http://localhost:8788 in both sessions, register two accounts (add each other under **Friends**, or use the table code), go to **Training Center → Live PvP**, create a table in one session and join it from the other. The hand starts 3 seconds after the second player sits down. To test reconnecting, close one tab and reopen the table within 60 seconds; to test the timer, simply wait 30 seconds on your turn.

## Checks

```powershell
npm test             # domain rules, permissions, scoring, validation, backend (login, sessions, lockout, admin rights),
                     # poker engine (hand ranking, side pots, raise rules, bots), live room logic, tickets, training API
npm run lint
npm run functions:check # type-check the Pages Functions
npm run worker:check    # type-check the training Worker
npm run build
```

The backend tests run the real request handler with an in-memory store. A manual smoke test against `wrangler pages dev` (local D1) covered the website, assets, the 404 page, registration, duplicate usernames, wrong passwords and protected routes from a single address.
