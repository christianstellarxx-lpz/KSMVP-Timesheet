# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project overview

KSMVP VA Tasks — a Virtual Assistant time-tracking and task-reporting web app for the Kevin Spann Mentorship Value Program ("We Make AI Easy"). VAs send a Start-of-Day plan and an End-of-Day report each day (no clock times or hours — since November 2026 the app records what a VA worked on, not when, and it is not a payroll basis); admins review the org-wide dashboard and leave feedback; a Sales Producer has a separate "Sales Desk".

Stack: Next.js 15 (App Router, React 19 Server Components + Server Actions), TypeScript, Prisma 6 + PostgreSQL, Tailwind CSS 3, Zod validation, `jose` JWT session cookies, Luxon for timezone handling. Deployed on Vercel.

## Commands

```bash
npm run dev          # Next dev server (http://localhost:3000)
npm run build        # prisma generate + migrate deploy + db seed + next build (this is what Vercel runs)
npm run typecheck    # tsc --noEmit
npm test             # vitest run (tests live in tests/**/*.test.ts)
npm run test:watch   # vitest watch mode
npx vitest run tests/time.test.ts            # run a single test file
npx vitest run -t "etPlanWeek"               # run tests matching a name
npx vitest run tests/stretch.test.ts         # pure replay-integrity + forgery tests
npx vitest run tests/stretch.db.test.ts      # DB-backed rules; needs DATABASE_URL, skips without it

# Database (Prisma)
npm run db:migrate   # prisma migrate dev — create/apply a migration locally
npm run db:deploy    # prisma migrate deploy — apply pending migrations (prod)
npm run db:seed      # tsx prisma/seed.ts — idempotent upsert of team members
npm run db:studio    # Prisma Studio
npm run db:reset     # DESTRUCTIVE: drops + recreates + reseeds the DB
npm run setup        # generate + deploy + seed (first-time local setup)

# Games
npm run word:schedule                        # print which word lands on which ET day
npm run word:schedule > docs/word-answer-schedule.md   # regenerate the review doc

# Live office art (Python: pillow, numpy, scipy)
python scripts/office-sprite.py              # build characters/<slug>.png from _chunks/
python scripts/office-assets.py              # re-run after any change to public/office art
```

There is no ESLint step; `npm run typecheck` is the lint gate. Always run `typecheck` after non-trivial changes.

## Environment & database

- Copy `.env.example` to `.env`. Required: `DATABASE_URL_UNPOOLED` (the connection the app/Prisma actually uses — see `datasource` in `prisma/schema.prisma`), `DATABASE_URL`, and `AUTH_SECRET` (JWT signing secret, ≥32 chars). Optional `GEMINI_API_KEY` (End-of-Day drafts; without it the draft is just the Start-of-Day text) and `GEMINI_MODEL` (default `gemini-3.5-flash-lite`).
- **PostgreSQL for both dev and prod** — there is no local SQLite/Docker DB. Use a hosted Postgres (Neon, Vercel Postgres, Supabase); the same `DATABASE_URL` works locally and in production. (`prisma/dev.db` is a stale leftover, not used.)
- Env access goes through `src/lib/env.ts` (lazy, throws a helpful message if missing). Don't read `process.env` directly for app config.
- Neon serverless cold-starts are handled explicitly: DB mutations run through `withTx()` in `src/lib/timeEntries.ts`, which retries transient connectivity errors (P2028, P1001, etc.) and never surfaces raw DB errors to users.

## Architecture

### Roles & auth (`src/lib/session.ts`, `src/middleware.ts`)
Six roles, stored as validated strings (not DB enums): `ADMIN`, `VA_ADMIN`, `VA`, `INTERN`, `VA_NEW`, `SALES_PRODUCER`.
- Capability helpers: `canViewAdmin` (ADMIN, VA_ADMIN), `canViewVa` (VA_ADMIN, VA, INTERN, VA_NEW), `hasFullVaTools` (every VA role but VA_NEW — gates the week planner, the Gemini End-of-Day draft, games, and the 5 PM End-of-Day schedule; a "New VA" gets Start/End of Day, PTO and feedback only, and their End of Day reaches admins at once), `canViewSales` (SALES_PRODUCER), `isFullAdmin` (ADMIN only — gates destructive actions).
- Login is **PIN-based, no username typed**: a user picks their account and enters a 4-digit PIN (`quickLoginAction` in `src/app/login/actions.ts`). Every seeded account starts with PIN `0000` (`DEFAULT_PIN` in `src/lib/validation.ts`); users change it in Account settings. PINs are bcrypt-hashed (`src/lib/password.ts`) and stored in `User.passwordHash`.
- Session is a signed JWT in the `ksmvp_session` httpOnly cookie. It is a **browser session cookie** — `createSession` sets no `maxAge`/`expires`, so closing the browser signs the user out. The JWT's own 7-day `TOKEN_MAX_AGE_SECONDS` expiry is only a server-side backstop for a browser left open for days; don't mistake it for the login lifetime, and don't reintroduce a cookie `maxAge`.
- **Sessions self-heal — never tell a user to clear cookies.** Every token carries a `v` claim (`SESSION_VERSION` in `src/lib/sessionCookie.ts`, imported by both the node and edge sides so they can't drift). A cookie that fails to verify for *any* reason — wrong version, rotated `AUTH_SECRET`, expired, corrupt — is rejected **and deleted by the middleware** on the way to `/login`, which is in the matcher solely so a stale cookie gets cleared on arrival. **Bump `SESSION_VERSION` whenever a change should sign everyone out**; that is the supported way to retire live sessions. The one carve-out: `POST /login` is never cleared, because the login Server Action owns that response's `Set-Cookie`. `middleware.ts` is a coarse edge guard that bounces unauthenticated requests off `/va`, `/client`, `/sales`, `/account`. **The authoritative check is the per-route guard** — `requireAdmin()` / `requireVA()` / `requireSalesProducer()` called at the top of each route's layout/page. Guards redirect to the role's home (`homePathForRole`) on mismatch.

### Route map (`src/app/`)
App Router, one area per role. Each area has a `layout.tsx` that runs the auth guard, a `page.tsx` (Server Component that fetches data via a `src/lib/*` module), and often `actions.ts` (Server Actions for mutations).
- `/` → redirects to role home or `/login`
- `/login` → PIN login; on desktop the live office fills the right half
- `/va` → VA "my day" dashboard (Start of Day / End of Day, "Plan my week", PTO, admin feedback). Daily Flappy used to render here and is now **hidden** — see the note in `VaDayClient.tsx` for how to bring it back. The live office sits under My Day at full shell width (desktop only).
- `/va/games` → the game / leaderboard page: Reigning Champion spotlight + this month's rotating game (**Trap Shift** from November 2026) + its monthly leaderboard + the "Past champions" wall of fame. The route and its "Games" nav label stay stable across rotations — only the game inside changes.
- `/client` → org-wide **admin** dashboard (naming is historical — "client" = admin, not a customer). `/client/vas` manages members.
- `/sales` → Sales Producer's Sales Desk (notices to team channels)
- `/account` → change PIN
- `/api/minigame/session` (GET), `/api/minigame/start` (POST), `/api/minigame/score` (POST), `/api/minigame/leaderboard` (GET) → the Stretch Goal API. These are the only Route Handlers in the app (everything else uses Server Actions); they exist because the game needs per-run round trips without a page revalidation. They are **not** in the `middleware.ts` matcher — they enforce auth themselves and return 401/403 JSON rather than redirecting to `/login`. (The archived Word Guess routes followed the same pattern — see `src/games/_archive/wordle/`.)

### Time model (`src/lib/time.ts`) — read this before touching any date logic
- **Storage is always UTC; display is always America/New_York ("ET"), for every user regardless of their machine timezone.** ET is EST/EDT depending on date — Luxon resolves DST; never hardcode a UTC offset.
- `workDate` is the ET calendar day, stored anchored at UTC-midnight so entries near midnight land on the intended day. Convert with `etDateStringToStorageDate` / `storageDateToEtDateString`.
- **There is no time clock.** Clock-in/out, hours worked and the on-time/late chips were removed in November 2026. The only fixed time of day is `EOD_PUBLISH_TIME` (5:00 PM ET), when scheduled End-of-Day reports reach admins; `EOD_PUBLISH_LABEL` derives from it — never hardcode "5:00 PM".
- `etPlanWeek()` gives the weekly planner's Mon–Fri ET dates (the coming week on a Saturday/Sunday).

### Data model (`prisma/schema.prisma`)
- `User` — role, name, title, email (unique), passwordHash. Self-relation `ClientVAs` is reserved for future per-manager scoping (the admin dashboard is org-wide today). **`removedAt` = removed from the team** (Team page, full admins only, never yourself). It is a soft remove and must stay one: hard-deleting a user cascades away their reports and every comment they wrote, and the seed's upsert would re-create a seeded member on the next deploy. A removed member can't sign in — the login list, `quickLoginAction` and `getSession()` (one cached DB read per request) all reject them — and they drop off the roster, roll call, admin VA filter and Sales Desk recipients. Their history stays visible. New lists of "current members" should filter `removedAt: null`.
- `TimeEntry` — one daily report per VA per ET day (the name is historical). Created OPEN by Start of Day (`startDayForVa`), CLOSED by End of Day (`endDayForVa`); a past OPEN day becomes INCOMPLETE ("missing End of Day") and is finished with `resolveStaleForVa`. `entryType` WORK | PTO (PTO is a day marker, no reports). Invariant "at most one OPEN entry per VA" is enforced at the app layer inside a transaction, not by a DB constraint. **`timeIn` / `timeOut` / `hoursWorked` are retired** — kept so past rows keep their history, but nothing writes or shows them; don't bring them back into the UI.
- **`publishAt` = the "Sched" scheduler.** Every End of Day is scheduled: hidden from admins until 5:00 PM ET on the work date (visible at once if submitted later). While `publishAt` is in the future the entry is masked from the admin dashboard (the start-of-day part still shows); `null` = visible immediately (PTO, finished past days, old rows).
- `DayPlan` — the VA's weekly planner: one row per VA per workday, unique `(vaId, workDate)`. It only **prefills** that day's Start of Day — the VA still reviews and submits it. Admins never see plans. Past days and days already logged are read-only (`src/lib/plans.ts`).
- **Gemini End-of-Day draft** (`src/lib/gemini.ts`, plain `fetch` to `generateContent`): when End of Day opens, `draftEndOfDayAction` rewrites that day's Start of Day in past tense. It is a **draft the VA edits**, never auto-posted, because planned is not done. The text sent is read from the DB by entry ownership, never from the client; only task text is sent. Any failure (no key, timeout, quota, the ~10/day per-VA cap) falls back to the Start-of-Day text, so End of Day never blocks on Gemini.
- `Comment` — admin/VA-admin feedback on an entry (`target` START | END | GENERAL); `readAt` drives the VA's unread-feedback notification. The VA's "Done" button only sets `readAt`, never deletes, and the "Feedback history" button on My Day lists read and unread notes together.
- `GameScore` — one Flappy Bird score per user per ET day (VA dashboard game); powers a leaderboard. `gameKey` is `"flappy"` on every row — this table has only ever held Flappy scores, and the column exists so that provenance is explicit rather than implied.
- `WordPuzzle` — one row per ET day for the Daily Word Guess: the shared `answer` for that date. Materialized on the first request of the day so every user provably reads the same word; an existing row is never rewritten.
- `WordEntry` — one VA's attempt at one puzzle (`guesses` / `guessPatterns` JSON arrays). The unique `(vaId, puzzleId)` constraint is what enforces one attempt per day. `guessCount` is 1–6 when solved and 0 when the attempt ends unsolved — use `guesses.length` for "guesses used".
- `Notice` — Sales Desk message to a fixed channel (`TECH_SUPPORT` | `ADMIN_INQUIRY`); **one row per recipient** so read-state is per-person.
- `MiniGameRun` — one ranked run of a **replay-verified** mini-game (Stretch Goal today; deliberately generic, so a future game of the same shape just picks a new `gameKey`). Created **empty at `status: "issued"`** when the server hands out the seed, moved to **`"started"` the instant the player presses Start** (this is what spends the single daily attempt), and filled in at **`"submitted"`** once the replay verifies. That three-phase shape is what makes the seed un-rerollable *and* the attempt un-repeatable. `score` / `perfects` / `tier` are always `simulateRun()`'s output — a client-supplied score is never read. The unique `(userId, gameKey, playedOn)` index is what enforces one ranked run per day; do not weaken it to a UI check.
- `WordPuzzle`, `WordEntry` and `MiniGameRun` all carry a nullable `organizationId` — unused today (single-tenant), added up front as Phase 4 multi-tenant prep.

### Live office (`src/lib/office/`, `src/components/office/`)
A watch-only illustrated office of the team on `/login` (right half) and at the bottom of `/va`, desktop (`lg`) only, never on `/client`. Spec: `docs/superpowers/specs/2026-11-04-pixel-office-design.md`.
- **No state anywhere.** Each viewer computes the same scene from the ET clock: `schedule.ts` plans a person's day from `(ET date, slug)` with a seeded hash (no `Math.random`), `motion.ts` turns that into a position and sprite row at any minute, `path.ts` walks them along `walkable.txt`, `layers.ts` sorts people and furniture by baseline y with the seat overrides. All four are pure and unit-tested. Clicking someone makes them wave, locally only.
- **Who shows:** `getOfficePeople()` (`src/lib/officeRoster.ts`, server-only) hides removed members and anyone with a PTO entry today. Marc (`marc-fey`, CIO) exists only in `OFFICE_ROSTER` — no account, never hidden. The executives always eat at the top end of the lunch table.
- **Art pipeline:** source art lives in `public/office/` (`_chunks/` is git-ignored source, never delete it). `scripts/office-sprite.py` builds `characters/<slug>.png` from the chunks; `scripts/office-assets.py` writes everything the browser loads into `public/office/web/` (WebP bg + sheets, `walkable.txt`, the object id map `objects.png` + `objects.json` with the lunch-chair split). Re-run it after any art change; it asserts every lunch seat has one chair. Seat feet points are in `public/office/seats.txt`.
- **Dev only:** `?office-time=2026-11-09T12:20` on either page starts the office clock at that ET moment.

### Games & the monthly leaderboard harness
- **`GAMES_ENABLED`** in `src/lib/features.ts` switches every game off at once (it was off for October 2026, back on in November). While off: no Games nav tab, no game card on My Day, `/va/games` redirects to `/va`, every `/api/minigame/*` route returns 404, and `submitGameScoreAction` refuses. `MAX_ATTEMPTS` beside it is tries-per-day by `gameKey`.
- **Trap Shift** (`src/lib/trapshift/`, November 2026 on) is the live game: three levels, **5 tries per VA per ET day** (`MAX_ATTEMPTS_PER_DAY` in the core), one `MiniGameRun` row per try. Same anti-cheat contract as Stretch Goal: `/api/minigame/start` issues the seed, routes and save point and spends the try; `/score` replays `{ runId, log }` on the *stored* seed/routes/`startCp`; the tries cap is the DB's `UNIQUE (userId, gameKey, playedOn, attemptNo)` + `CHECK (attemptNo BETWEEN 1 AND 5)`. Starting again abandons the open try (still counted). A log claiming more play than real time since issue is rejected (422) and flagged; 300s and solver-shaped input timing (`flags.ts`) are flagged for review, never blocked. `trapShiftRender.ts` is browser-only.
  - **Versioned cores.** `trapShiftCore.ts` is v3 (live); `trapShiftCore.v1.ts` is kept frozen so v1 rows stay verifiable (v2 was never released). `CORES` in `game.ts` maps `replayVersion` → core, and a row is **always replayed with the core of its own `replayVersion`** (written at start) — never re-scored on a newer one. `/start` takes `{ clientVersion }` and answers 409 `update_required` (no row, no try spent) to an out-of-date page. **Any change to physics, levels, traps, the Collector, the fire or RNG order = new core file + bump `REPLAY_VERSION` + new fixtures** (`tests/trapShift.fixtures.v<N>.json`).
  - **Score (v3)** = how far you got: Level 1 0–100, Level 2 101–200, Level 3 201–300, no bonuses. A VA's season score is their **best single try** (not a sum), ties to fewer `frames`, then earlier `submittedAt`; only `replayVersion >= 3` rows count, which is what reset the November board.
  - **Save points** (0 L1 start … 5 L3 half; `startCp` / `checkpointReached` columns): `/start` picks `startCp` = the max `checkpointReached` over today's *submitted* tries on the current version. The client never chooses it — a log only replays correctly from the start point it was played from.
  - The Collector's art is `public/games/trap-shift/collector.webp` (512×512, transparent, faces left). The one-time "new rules" banner is dismissed per user via `User.trapShiftV3SeenAt`.
- **Stretch Goal is archived** (`src/games/_archive/stretch/`, retired November 2026) — same pattern as Word Guess; its README says how to bring it back. `core.ts` and `stretchResolver.ts` stay active for September's wall-of-fame entry.
- **`VOID_SEASONS`** in `registry.ts` marks seasons that don't count: greyed out on the wall of fame and skipped by Reigning Champion. October 2026 is void (games were off; only one VA played).
- **The daily-attempt gate is shared.** `isClockedInToday()` in `src/lib/game.ts` is the single definition of "one try a day, after Start of Day" (the name predates the removal of clock-in; it now means "has a WORK entry today"). The game components' copy still says "Time In" — update it if games are switched back on. Don't reimplement it in a new game.
- **Daily Flappy is hidden, not deleted.** `components/va/FlappyGame.tsx`, `lib/game.ts`, `submitGameScoreAction`, and every `GameScore` row are intact — the monthly Flappy resolver still powers the Reigning Champion box for months when Flappy was the rotating game (July 2026 resolves to a real winner from this data).
- **Daily Word Guess is archived, not deleted** (`src/games/_archive/wordle/`, retired September 2026). Its component and its two Route Handlers moved out of the active path — the routes specifically had to leave `src/app/`, or they would still be registered and still accept guesses into a closed season. Its scoring lib (`src/lib/word/logic.ts`, `lists.ts`, the JSON word lists) deliberately stayed put, because `wordResolver` is **still active**: it is what renders August on the wall of fame. `WordPuzzle` / `WordEntry` rows are untouched. The archive folder's README says how to bring it back.
- Word selection was deterministic: `dayIndex = days since WORD_EPOCH_DATE` (ET, Luxon), indexed into the answer list after one fixed-seed shuffle (`ANSWER_SHUFFLE_SEED`). **Changing either constant reshuffles every past and future day**, which would rewrite played history — they stay frozen even now the game is archived.
- **Stretch Goal** (`src/lib/stretch/`) is a **replay-verified** hold-and-release bridge game. There is a prize attached, so the anti-cheat model is the design:
  - `core.ts` is pure and unit-tested — a fixed-timestep deterministic simulation whose only input is "was the pointer held on step N", so a finished run compresses to `{ seed, holds[] }`.
  - **`core.ts` is imported by both the client component and the server scorer**, so the played simulation and the verified one cannot drift. It is a separate file from the component *because* it has to be: a `"use client"` module's named exports become client-reference proxies when a Route Handler imports them, so `simulateRun` could not be called on the server from there.
  - Four things not to weaken: the seed is issued **by the server, once per ET day, and never re-rolled** (a refresh reads the same row back); the stored score is **`simulateRun()`'s output, never the client's** (there is no score field in `stretchRunSchema`, so there is nowhere to lie); one run per day is a **database constraint**; and **the attempt is spent on START, not on submit**.
  - **The run lifecycle is `issued` -> `started` -> `submitted`, and `started` is load-bearing.** `POST /api/minigame/start` claims the day with a conditional update before the first frame is simulated, so concurrent tabs cannot both win. Consuming the attempt on submit instead made the rule "one *submission* a day": a player could quit mid-run, reload, be handed the same seed back, and rehearse the identical layout until they liked their score. `submitRun` therefore accepts **only** a `started` row — skipping `/start` is refused, not tolerated. An abandoned run stays `started` at score 0 and the day is gone; that is deliberate, and the ready screen warns before the run begins.
  - Transcendentals are quantised to 4 decimals (`q()`) because `Math.sin`/`cos` are not bit-identical across JS engines — that is what lets a run played in Safari verify against Node's V8.
  - **`TIERS` and the physics constants are frozen.** Changing any of them invalidates every stored replay: bump `REPLAY_VERSION` and treat older rows as unverifiable rather than silently re-scoring them.
- **Leaderboards are resolver-based** (`src/lib/leaderboards/`). Each rotating game supplies a `GameResolver` that turns its rows into a ranked monthly table; `registry.ts` maps a month to the game that was live then (`GAME_ROTATION`). To hand next month to a new game: add a resolver file plus one rotation entry — no leaderboard rework, and the Reigning Champion box follows automatically.
- Stretch Goal scoring: +1 per ledge, +2 for landing the yellow centre mark; a season ranks each VA's **single best run**, ties broken by perfects then runs played. One *try* a day, not one score a day — see the run lifecycle above. Its unlock is stricter than the shared gate — timed in **and** a start-of-day task saved (`isUnlockedToday` in `src/lib/stretch/game.ts`, which composes `isClockedInToday` rather than restating it).
- Word scoring (archived, but still resolved for August): 10/6/5/4/3/2 points for a solve in 1–6 guesses, +1 for playing at all, +1 per 5 consecutive solved **workdays** (Mon–Fri; a fail *or* a skipped workday resets the run), tiebreak = fewest total guesses. Its leaderboard's "Today" column carried **tile colours only**, never the words — that is what kept it spoiler-free.
- **Two boards, not one.** The season board (`getSeasonLeaderboard`) ranks each VA's single best run of the month, so it barely moves day to day; `getDailyTally()` is today's scoreboard and sits above it in the rail. Its "still to play" figure counts VAs who are **unlocked today and have not yet spent their run** — PTO and unstarted shifts are excluded, so it means "can still play", not "has not played". Someone who started and abandoned is in neither number: their attempt is gone, and they never submitted. It is a count, not a list, deliberately — the card should say whether the day is done without being a public roll call.
- **`getPastChampions()`** in `registry.ts` is the wall of fame, and the reason archiving beats deleting: every past month is resolved through the game that was live *then*, so a retired game keeps its history.
- Month helpers (`monthBounds`, `previousMonthKey`, …) live in `src/lib/leaderboards/months.ts`, not inside a game module; `word/logic.ts` re-exports them so existing imports still resolve.

### Server-side data flow — the dominant pattern
1. Server Component page calls a `src/lib/*.ts` module (marked `import "server-only"`) that reads via Prisma and returns a **DTO** (plain serializable object, e.g. `EntryDTO`) — Prisma models never cross into client components.
2. Client components (`"use client"`) render DTOs and submit to **Server Actions** (`actions.ts`) using `useActionState` + the `FormState` shape in `src/lib/formState.ts`.
3. Actions validate with the Zod schemas in `src/lib/validation.ts`, call the corresponding `src/lib/*` mutation (which returns `MutationResult = {ok:true} | {ok:false, message}`), then `revalidatePath` the affected route.
- Domain logic per area lives in its lib module: `timeEntries.ts`, `plans.ts`, `gemini.ts`, `dashboard.ts` (admin view), `rollcall.ts`, `sales.ts`/`notices.ts`, `vas.ts`, `comments.ts`, `game.ts`. Keep new business logic in these modules, not in components or actions.
- Ownership is enforced in the query `where` clause (e.g. a VA can only edit `{ id, vaId }`), not just in the UI.

## Conventions
- Path alias `@/*` → `src/*` (configured in `tsconfig.json` and `vitest.config.ts`).
- All task/urgent/report text is stored verbatim and rendered only as React text children (auto-escaped) — never `dangerouslySetInnerHTML`, so no HTML sanitization is needed. Zod trims input.
- Prisma Client and `bcryptjs` are kept out of the client bundle via `serverExternalPackages` in `next.config.mjs`.
- Seeding is idempotent (`upsert` by email, no `deleteMany`) so it's safe to re-run against production without wiping logged hours. The team roster is the `MEMBERS` array in `prisma/seed.ts`.

## Rebranding / duplicating for another brand
Brand identity is centralized. To spin up a copy for a different company, change these (and nothing else needs to touch business logic):
- **Brand colors & fonts:** `tailwind.config.ts` (the `brand.blue/orange/yellow` palettes, `fontFamily`) and the mirrored CSS variables + component primitives (`.btn`, `.card`, `.field-*`, `.chip`) in `src/app/globals.css`. Fonts are loaded in `src/app/layout.tsx` (Poppins + Open Sans via `next/font`).
- **Logo & tagline:** `src/components/Logo.tsx` is the single swap point (currently a text lockup "KSMVP VA Tasks" / "We Make AI Easy" with a "K" mark placeholder — designed to be replaced with an `<Image>`).
- **App metadata / theme color:** `title`, `description`, `viewport.themeColor` in `src/app/layout.tsx`.
- **Team roster & default accounts:** `MEMBERS` in `prisma/seed.ts` (names, emails, roles, titles). Note emails are lowercased on seed.
- **Daily-report owner:** `DAILY_REPORTER_EMAILS` in `src/lib/session.ts` (whose email gets the "Daily Roll Call" panel).
- **Package identity:** `name`/`description` in `package.json`.
- **Cookie name:** `SESSION_COOKIE_NAME` in `src/lib/sessionCookie.ts` — the one place it's defined; both `session.ts` and `middleware.ts` import it.
- **Report timing:** `EOD_PUBLISH_TIME`, `ET_ZONE` in `src/lib/time.ts` if the new brand's report time or timezone differs.
- **Games:** the `"KSMVP Word"` prefix in `emojiGrid()` (`src/lib/word/logic.ts`), `CHAMPION_FALLBACK` in `src/lib/leaderboards/registry.ts` (the placeholder champion shown only until a real previous-month winner exists), and the `C` palette + `CSS` block in `src/components/games/StretchGoal.tsx` (navy `#303E7A` / orange `#F67F25` / yellow `#FBCE1B`, straight from the brand book).
- Grep for `KSMVP`, `Kevin Spann`, `kevinspann.com`, and `ksmvp` to catch remaining brand strings.
