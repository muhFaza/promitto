# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Promitto is a self-hosted WhatsApp message scheduler. One VPS, one container, SQLite, Baileys. No SaaS, no signup, admin-provisions users. Prod: `https://wa.muhfaza.my.id`.

## Commands

Everything runs in Docker; you don't need Node on the host.

```bash
cp backend/.env.example backend/.env       # defaults are fine for SQLite dev
docker compose up --build                  # backend :3000, frontend :5173

docker compose exec backend  npm run typecheck   # tsc --noEmit
docker compose exec backend  npm run lint        # eslint .
docker compose exec frontend npm run typecheck
docker compose exec frontend npm run lint

docker compose exec backend npm run db:generate  # after editing db/schema.ts
docker compose exec backend npm run db:migrate

docker compose exec backend npm run cli:create-superuser
docker compose exec backend npm run cli:reset-superuser-password

docker compose exec backend npm run verify                # every backend suite, fail-fast
docker compose exec backend npx tsx scripts/test-interaction-flush.ts   # recents assertions
docker compose exec backend npx tsx scripts/test-retention-sweep.ts     # retention assertions
docker compose exec backend npx tsx scripts/test-ip-anonymize.ts        # IP coarsening assertions
docker compose exec backend npx tsx scripts/test-version-compare.ts      # version-compare assertions
docker compose exec backend npx tsx scripts/test-scheduler-send.ts      # sending: outages, crashes, retries, delivery
docker compose exec backend npx tsx scripts/test-scheduler-lists.ts     # sent/failed lists, undo, resume, delete
docker compose exec frontend npm run verify              # every frontend suite
```

**There is no test framework.** No runner, no `*.test.ts` anywhere — so there is no "run a single test". `npm run verify` is a plain `&&` chain of standalone suites, fail-fast; the list is the `verify` line in each `package.json`. The backend ones mostly use their own throwaway SQLite file. `test-scheduler-send` and `test-link-code` also run real Baileys against a local fake (`scripts/helpers/`), so none of them ever contacts WhatsApp. They have to pass on a slow machine: wait for an event, not for a few milliseconds. The one check against the real WhatsApp is `scripts/real-whatsapp-check.ts`, run by hand with a spare number before a deploy that touches Baileys or sending. **`.github/workflows/deploy.yml` runs BOTH before the image is built**, so a change that widens the retention delete predicate fails the deploy instead of reaching production — that gate is the closest thing to a backup this project has. The frontend half was added after the date helpers shipped a bug that a suite existed for but nothing ran; if you add a suite, wire it into a `verify` script or it does not exist. Verification is `verify` + `typecheck` + `lint` + exercising the app. If you add tests, you are also picking the runner; say so rather than assuming one exists.

`scripts/test-seed-superuser.ts` and `scripts/test-reset-superuser.ts` are **not** tests — they are non-interactive stand-ins for the `@inquirer/prompts` CLIs (which need a TTY), e.g. `tsx scripts/test-seed-superuser.ts <email> <password>`.

`scripts/test-interaction-flush.ts`, `scripts/test-retention-sweep.ts` and `scripts/test-ip-anonymize.ts` **are** real verification suites despite sharing that prefix. The IP one needs no database — `anonymizeIp` is pure — and is mostly rejection cases, because a fabricated prefix is indistinguishable from a real one once it is in `sessions.ip`. The retention one asserts that expired history is deleted while active and recurring schedules survive, that tenancy holds, and that dry-run deletes nothing — run it after touching `modules/privacy/retention.ts`. As for the recents one: 9 `node:assert/strict` assertions over `recordInteractions` / `recordPinStates` / `listRecent`, against a throwaway SQLite file it migrates and deletes (never the dev DB), exiting 1 on the first failure. Run it after touching recency, pin mirroring, or the recents query. It is still not a *framework* — no runner, no discovery, and nothing else is covered.

The frontend suites share `scripts/check.ts` and cover the draft and submit rules, what one user leaves behind for the next, repeats, quick times, connection handling and the service worker. `test-stores` fails by itself when a new store isn't cleared at sign-out.

`frontend/scripts/test-dates.ts` is 29 assertions over `formatFriendly` / `formatCountdown` against a pinned `now`, covering calendar-day boundaries, the year rollover, and every rung of the countdown ladder. Run it after touching either helper. It exists because that logic already shipped a real bug — a single-unit countdown read "in 1 day" directly beneath a date two days out — and only a pinned `now` can prove the two helpers agree.

Dev-compose gotcha: `backend/node_modules` is a named volume. After changing `backend/package.json`, run `docker compose run --rm backend npm install` or rebuild — otherwise the volume masks the new deps.

## Architecture

### One process, four long-lived things

`backend/src/main.ts` starts the Express server, then boots the other three **in this order, all of it deliberate**: `sessionManager.restoreAll()` raced against `BOOT_RESTORE_TIMEOUT_MS` (30s — a slow pairing must not hold the rest of the process hostage), then `schedulerPoller.start()`, then `sessionManager.startSupervisor()` *after* the restore race because both open sockets and letting them overlap races the same handle, then `memoryMonitor.start()` last so its first window measures a settled process rather than the allocation storm of boot. Teardown runs the reverse-ish order on SIGTERM/SIGINT: monitor → poller → sessionManager → server (`server.close()` plus `closeAllConnections()`, or the never-ending SSE streams make the clean path unreachable).

`unhandledRejection` / `uncaughtException` log the cause and then run the **full graceful shutdown**, not a bare `process.exit`: Baileys still closes its sockets cleanly and pending contacts still flush. It exits **non-zero** on purpose so `restart: unless-stopped` restarts us, and `shutdown()` is re-entrancy-guarded — a second signal, or a fault raised from inside the teardown, exits rather than unwinding twice. Before these handlers existed a stray rejection killed the process with no log line at all.

`process.umask(0o077)` is the first *statement*, so every file the process creates at runtime (SQLite DB, Baileys creds) is private by default. Note it is **not** in force during module evaluation: ESM hoists all `import`s above it, so anything created at import time predates it. Nothing currently relies on that — `db/client.ts` `chmodSync`s the DB/WAL/SHM explicitly, and auth state is written well after boot — but don't add import-time file creation and assume the umask covers it.

Both the poller and the `SessionManager` are **module-level singletons holding in-memory state** (open sockets, sending lanes). This is why replicas are forbidden — two processes would double-send and fight over the same WA sockets.

### Request path

`server.ts` → `requestLogger` → `express.json({limit:'1mb'})` → `cookieParser` → `/api/health` → six routers → `errorMiddleware`. No CORS middleware: dev goes through Vite's `/api` proxy (`VITE_PROXY_TARGET`), prod is same-origin because the same Express process serves `frontend/dist` with an SPA fallback for any non-`/api` GET.

`/api/health` returns `{status, db, sessions, wa: {expected, connected, lastCheckAt}, mem: {rssMb, heapUsedMb, heapUsedPct}}`. **`wa` and `mem` are conditionally spread** — if the call behind either throws, the key is omitted entirely, never sent as `null`. `mem` is a point-in-time read of the same numbers the 5-minute telemetry line carries, so heap pressure can be checked without shelling into the box. `wa.lastCheckAt` is the last supervisor tick (epoch ms, `null` before the first): an idle tick logs nothing, so without it a wedged supervisor looks exactly like a healthy one. Stale by more than ~60s means nothing is watching the sessions any more. **`status` is driven by the DB ping alone, deliberately** — `deploy.yml` greps for `"status":"ok"` to decide whether to roll back, and a fresh container legitimately takes ~13s to restore its WhatsApp sessions, so a WA-aware `status` would roll back every deploy. `wa.expected` vs `wa.connected` is the signal instead: divergence means the container is up and serving while WhatsApp is dead, which went unnoticed for 1h15m in Aug 2026. The endpoint must never throw — a 500 here trips the rollback.

Routers and their gating (`A` = `requireAuth`, `P` = `requirePasswordRotated`, `C` = `requireCsrf`, applied via `router.use(...)`):

| Mount | Gate | Notes |
|---|---|---|
| `/api/auth` | none (`/me` uses `A`) | `login`, `logout`, `me` — both POSTs are deliberately CSRF-exempt |
| `/api/users` | `A` + `P` + `C` + `requireSuperuser` | list/create/disable/enable/reset-password/delete — both create and reset return an invite link, never a password |
| `/api/invite` | **none** | `GET /:token` (lookup), `POST /:token` (set password + sign in). Public and CSRF-exempt on purpose — see Auth model |
| `/api/wa` | `A` + `P` + `C` | `connect`, `link-code`, `disconnect`, `logout`, `status`, `events` (SSE; re-checks the session before every write) |
| `/api/contacts` | `A` + `P` + `C` | list (search, limit capped 200, `offset`, returns `total`), `recent` (WA-pinned first, then interaction recency, limit capped 50), create, rename, `GET /:id/avatar` (302 to the WA CDN, or 404), `POST /purge-synced` (registered above `/:id` so the literal path wins), delete |
| `/api/scheduler` | `A` + `P` + `C` | create, list (`?status=upcoming\|recurring\|history\|failed`; every list also returns `counts`, and history/failed take `q`, `limit`, `cursor` and return `hasMore`, `nextCursor`), `GET /:id`, `preview`, patch, cancel (`DELETE /:id`), `POST /:id/undo-cancel`, and for cancelled repeats `POST /stopped/:id/resume` and `DELETE /stopped/:id` |
| `/api/version` | `A` | `GET /` — running version, commit, and whether the repo has a newer release. Behind auth on purpose: the repo is public but the version a *running* instance is on tells an unauthed scanner which advisories to try |
| `/api/settings` | `A` + `C`, `P` per-route | password, timezone, timezone list (`GET /timezones` un-gated by `P` on purpose), `retention`, `contact-sync`, `purge-data`, `DELETE /account` |

Every module follows `routes.ts` (zod parsing + HTTP) → `service.ts` (Drizzle, synchronous better-sqlite3). Services take `userId` as the first argument and scope every query by it — that per-query `userId` filter *is* the tenancy boundary; there is no row-level security underneath it.

### Wire conventions

- **Errors**: throw `errors.*()` from `lib/errors.ts`; `errorMiddleware` renders `{ error: { code, message, details? } }`. Bare `ZodError` is auto-converted to a 400 `validation_error`. The frontend's `apiRequest` unwraps that envelope into an `ApiError`.
- **Timestamps**: SQLite stores `timestamp_ms` integers; serializers (`lib/scheduled-message.ts`, `lib/contact.ts`, `lib/user.ts`) emit **epoch-ms numbers**, never ISO strings. The frontend formats with luxon in the user's TZ.
- **Never return a raw DB row** — go through the serializer, or you leak `passwordHash`, `pickedAt`, and friends.

### Data model (`backend/src/db/schema.ts`)

`users` → `sessions`, `invites` (PK is `token_hash`, `user_id` UNIQUE — one live invite per user), `wa_connections` (PK is `user_id`, so one WA number per user by construction), `contacts` (unique on `user_id + jid`), `scheduled_messages`, `sent_messages`. All child tables cascade on user delete. Migrations are Drizzle SQL files in `backend/drizzle/`; the prod entrypoint applies them before the server boots, so **every migration must be backward-compatible with the previous release** in case of rollback.

`sent_messages` is the log of tries, one row each, written before the try and corrected after it — it is not a mirror of `scheduled_messages`. "Sent" and "Failed" in the UI are both reads of this table. Failed is folded: `listFailed()` turns the attempts of one send into one entry and leaves out sends that later succeeded or are still being retried. There is no occurrence id in the log, so for recurring rows it works the boundaries out from the poller's own rules; if you change `MAX_RETRIES`, `MAX_LATE_MS` or the retry flow, re-check it.

`contacts.last_interaction_at` and `contacts.wa_pinned_at` are both nullable. `listRecent()` orders WA-pinned rows first (`wa_pinned_at DESC` — newest pin first, matching WhatsApp), then the rest by `COALESCE(last_interaction_at, newest scheduled_messages.created_at per recipient) DESC`; rows with none of the three signals are excluded, and a WA-pinned row always appears. The fallback subquery is scoped by `userId` on both sides — that filter is the tenancy boundary, and `scripts/test-interaction-flush.ts` asserts it.

**That ordering is not index-backed and don't assume it is.** `contacts_user_recent_idx` covers `(user_id, last_interaction_at)`, but the query's leading sort keys are `wa_pinned_at IS NULL`, `wa_pinned_at DESC`, and then a `COALESCE` over a grouped `scheduled_messages` subquery — SQLite sorts the result set for all three. At a per-user contact list of this size that is free; it stops being free at a scale this app is explicitly not built for.

`wa_pinned_at` is a **read-only mirror of WhatsApp's own chat pin**, never an app-local concept — an app pin that didn't correspond to a real WhatsApp pin would read as a bug. Nothing in the API writes it; only `recordPinStates()` does, from WA chat events. It is **latest-wins, not monotonic** (unlike `recordInteractions()`, which is both UPDATE-only and monotonic): an unpin is a `null` that must overwrite a timestamp, and a re-pin carrying an older stamp is still the current state. Don't "fix" it to match `recordInteractions()`. Caveat on an already-paired session: WhatsApp's app-state sync delivers pin *changes*, not the historical set, so pins that existed before this feature shipped only appear after an unpin→re-pin on the phone.

### Frontend

Vite + React 18 + Zustand v5 + React Router v6. All routes live under `/app` behind `RequireAuth` (`requireSuperuser` for `/app/admin`); `/` and `*` redirect to `/app`. State lives in six Zustand stores (`auth`, `compose`, `contacts`, `schedule`, `ui`, `wa`); `api/*` wraps `apiRequest`, and `api/sse.ts` wraps `EventSource`.

Compose **is** `/app` (`Dashboard.tsx`), with notices above it only when WhatsApp is down or a send failed. The Schedule page is list-only (tab in `?tab=`) and links back to `/app#compose`. Navigation is `components/ui/AppNav.tsx`: a bottom tab bar on phones, header links from `md` up.

`stores/compose.ts` holds the draft: person, text, once or repeat, time and repeat settings. It is saved to `localStorage` per user, shared between tabs, and cleared on send and on logout. "Send again", "Duplicate" and "Message" all work by filling it with `prefill()` and going to `/app#compose`.

**Submitting goes through `lib/submit.ts`, and the rules are in `lib/attempt.ts`; keep them out of the form.** Every message is created under an id chosen by the client. If no answer comes, the attempt stays open, and nothing else is created until `GET /api/scheduler/:id` has said what became of it: not found means go on with the *same* id (the first request may still arrive), cancelled means a new id, anything else means it worked. Retrying with a fresh id is how a message gets sent twice on a bad connection. `POST /api/scheduler` returns the existing row for a known id, except a cancelled one, which it refuses.

An edit sends only what the user changed, plus what it was (`was`), and gets a 409 `changed_elsewhere` if another device changed it meanwhile.

Repeats are cron on the server and plain controls in the UI. `lib/recurrence.ts` is the only place that converts between them; a cron the controls can't express opens under Advanced and is saved unchanged. Editing a recurring row only moves `next_run_at` when the cron or timezone actually changed, so a held send survives a typo fix.

`stores/contacts.ts` owns the **recents list only** — not the contact list, which stays local to the pages that fetch it. It pages 6 at a time (`RECENT_PAGE`) up to `RECENT_MAX = 48` via "Show more ↓"; each press refetches `/contacts/recent` at the larger limit rather than appending, and `limit` persists in the store so a refetch after a send keeps an expanded list expanded (`reset()` puts it back to 6). **`hasMore` is a heuristic**: the endpoint returns rows and no total, so a full page is the only "more exist" signal there is — it can be one press late, and that is accepted. Both `load()` and `showMore()` swallow their errors on purpose: the quick-pick is an accelerator, not a control, so a failed fetch hides it and leaves the picker to do the work. No toast.

## Scheduler invariants

Read `modules/scheduler/{poller,service,delivery}.ts` together before touching any of them. The order of harm they are written for: a message lost while shown as sent, the wrong text sent, a message sent twice, one user holding up another.

- **Lanes**: every connected user has one (`poller.ts`), and lanes run side by side. Within a lane it is one message at a time, with a 2–8s random pause before each (`lib/jitter.ts`), so a hung send or a backlog delays only its own user. A lane starts on every 30s tick and the moment a socket opens. There is no cap on lanes on purpose: a cap brings the waiting back.
- **What to send is decided after the pause, from the database** (`nextDue`). That is why an edit, a cancel, a disabled user or the 6h limit counts right up to the send. Don't pass rows across an `await`.
- **`next_run_at` is when the message was due and never moves for a retry.** `retry_at` holds the next try. The 6h limit (`MAX_LATE_MS`) and the message id both depend on the due time.
- **Held while offline**: no live socket, no lane, so an outage delays messages and costs no tries. Older than 6h, `expireOverdue()` fails them with `missed_window`; one-offs stop, repeats move to their next occurrence. It works in small slices, because loading a large backlog at once is what crashed the process on every boot.
- **Every try is written to `sent_messages` before it goes out**, as `interrupted`, and corrected afterwards. So a crash at any point leaves a line for WhatsApp's answer to land on. `picked_at` is set exactly while a try is under way; at boot `closeInterrupted()` turns what is left of that into a failed try.
- **The WhatsApp message id is derived, never stored for reuse** (`messageIdFor`: schedule, due time, recipient, account, text). The same send always gets the same id and any other never does. Both halves matter: a repeat under a new id is a second message, and a new text under an old id can be dropped by WhatsApp while we show it as sent.
- **Tries**: `MAX_RETRIES = 3` in total, 30s and 2m apart. A send gets 45s, which has to stay under Baileys' own 60s query timeout. After a timeout the socket is closed the normal way and reconnects ever more slowly for that user, up to 15 minutes.
- **"Sent" means written to the connection.** `delivery.ts` records what WhatsApp says next: `accepted`, `delivered` or `rejected` (read receipts are stored as delivered, never as read). It only moves forward. A rejection is a failure and isn't retried; a confirmation turns a failure back into a success and calls off a planned retry.
- **Unconfirmed**: `sent`, with an id, without an answer, written to a connection that is gone. Sent again under the same id at most `MAX_REPEATS` times, or marked failed with `unconfirmed` when it may not be repeated (edited, cancelled, over 6h late). Only once receipts we missed have had time to come in (Baileys says "caught up" before it has processed them, hence the wait). Repeating needs WhatsApp to have confirmed one of the user's last messages, and calling one `unconfirmed` needs a LATER one to be confirmed: if confirmations ever stop arriving, this must do nothing rather than send everything again or call arrived messages failed.
- **An edit is a new message**: full set of tries, new id. A save without changes changes nothing. While a one-off is going out it can't be edited (409); a repeat is changed from its next time on. `changed_at` marks the last edit, cancel or restart, and nothing sent before it is repeated.
- **After a cancel** (`stopped.ts`): undo and resume only ever switch a row back on with a `next_run_at` in the future, which is why neither can cause a second send. Deleting is for cancelled repeats only, and the statement carries every condition itself.
- **At most `MAX_ACTIVE` (1,000) active messages per user.** Nothing here may load an unbounded number of rows: one account could otherwise take the server down for everyone.
- **On exhaustion**: `once` → `is_active = false`. `recurring` → next natural occurrence. A repeat never dies from send failures, only from a cron expression that stops parsing.
- **Timezones**: per-user IANA, stored on the row at create time. `next_run_at` is computed by cron-parser in that zone and persisted as UTC ms.
- `once` rows take `nextRunAt` and reject `cronExpression`; `recurring` rows the other way round.
- **Rollback**: a release from before migration `0010` ignores the newer columns and can run on this schema, and nothing has to be cleared before going forward again (rehearsed three times in a row). It does behave like itself, though: it sends what a disabled user had on hold, uses up its tries on users who are disconnected, and repeats a message that was cut off mid-send under a new id.

What only a real WhatsApp connection can prove: that a repeated id shows up once at the recipient, and that answers arrive the way Baileys' source suggests.

## WhatsApp / Baileys (`modules/wa-sessions/manager.ts`)

`SessionManager` keeps a `Handle` per user: socket, status, latest QR, an `EventEmitter` that feeds the `/api/wa/events` SSE stream, and reconnect bookkeeping. DB (`wa_connections`) is the durable mirror; the handle is the truth while the process lives.

- Pinned exact at `7.3.1` (no caret). `sock.end()` returns a `Promise`, so every call site must `await` it or `shutdown()` returns before the sockets are actually closed. After any bump run `npm run verify`: `test-wa-baileys-upgrade` and `test-signal-tx-isolation` check the Baileys behaviour this app relies on.
- **Baileys is no longer patched.** rc14 created one `AsyncLocalStorage` per `makeWASocket()` and leaked it on every reconnect, so we carried a patch. 7.3.1 fixes it upstream with one shared instance whose value is a Map keyed by store. That keying is load-bearing: without it, store B running inside store A's transaction commits **B's Signal keys into A's backing store**, silent cross-account corruption. `test-signal-tx-isolation` asserts both halves, in `verify` and again in the Dockerfile.
- **`<status>` stanzas must be answered.** WhatsApp delivers contacts' status posts as `<status>`, not `<message>`. rc14 had no handler for it, and that is the likely cause of the close we saw about every 50 minutes, `Stream Errored (ack)` naming `<ack class="status" …>`. 7.3.1 answers each one with a receipt or an ack. If that close ever comes back it is now a **408**, not a 500: 7.3.1 maps a stream error with no code and no `<conflict>` to 408.
- **Before each send we look up the recipient's phone ourselves** (`manager.ts`). Baileys sends to whatever devices it could prepare, and counts it as sent even if the phone was not among them, which is also what a number without WhatsApp looks like. That is our own check rather than a patch, so it has to be tried again after every Baileys bump.
- **What 7.3.1 does around a send**, all of which the sending engine relies on:
  - `sendMessage` resolves when the bytes are written (20s at most), not when WhatsApp has them. A plain accept has no Baileys event: we read it from the raw `CB:ack,class:message`. Refusals and receipts come through `messages.update`, and a receipt can also arrive folded into `messages.upsert`.
  - Signal keys are stored before the message leaves. We wait for key writes the same way as for `creds.json` (`credSaves`), and a replaced socket can no longer write.
  - Baileys keeps the last 256 messages per connection for recipients who ask again, then calls our `getMessage`, which answers from `sent_messages` and only for the chat the message went to.
  - `logout()` resolves before the socket has closed, and `end()` can take 30s on a dead link.
  - The mapping cache has no limit (about 17MB per 20,000 people), so we empty it every hour. A torn key file counts as missing, so that contact heals instead of failing forever.
- **Baileys gets a filtered key store** (`auth-keys.ts`). Since 7.2.0 it saves a `message-secret` record for every message, with no age limit: in the file store, one file per message named after chat, sender and message id. That would outlive every retention setting, so `withoutMessageSecrets()` drops them. Only polls, encrypted edits and the like need them.
- Auth state = `backend/data/sessions/{userId}`, **0700 dir / 0600 files**, `creds.json` re-chmod'd on every `creds.update`. Baileys replaces a file by renaming the old one to `.bak` and a `.tmp` into place, so a crash can leave only `creds.json.bak`; `ensureAuthStatePresent()` accepts that, because Baileys reads it back. Don't loosen this; Baileys creds are as sensitive as the WA session itself.
- **WA closes sockets with no statusCode.** `message === 'disconnected'` and `statusCode === undefined` is normal server-side drop, not a logout. (Baileys wraps most of its own closes in Boom — `connectionClosed` 428 and `connectionLost` 408 — so a bare `undefined` is rare. None of these codes are branched on.)
- **Not every 401 is a logout.** Since 7.3.1 the HTTP status of a refused WebSocket upgrade arrives as the close code too (`WebSocket Error (Unexpected server response: 401)`). That is a proxy or edge answering before any login, so the close handler retries it instead of wiping the credentials.
- **Two-tier reconnect.** Fast ladder in the close handler: `2^n` capped 60s, `MAX_RECONNECT_ATTEMPTS = 7` → 1,2,4,8,16,32,60s ≈ 123s. Exhausting it writes `failed` but is **not terminal** — the supervisor takes over. Every close and every scheduled attempt logs; before this existed a drop logged nothing at all, which is why the Aug 2026 incident could not be reconstructed.
- **The WhatsApp Web version is looked up, never hardcoded, and looked up again after a 405.** WhatsApp retires old versions by refusing every connect with 405, which is not in Baileys' `DisconnectReason`. `WaVersionCache` (`wa-version.ts`) keeps one version until a socket that used it is refused, and never hands a refused version out from cache. Don't cache the lookup for the life of the process: that left WhatsApp down for three weeks in Dec 2026. `fetchLatestWaWebVersion()` never throws; on failure it returns Baileys' bundled default with `isLatest: false`, and that must not be cached either.
- **The supervisor is the backstop.** `startSupervisor()` runs a `reconcile()` every 60s comparing DB intent (`listRestorable()`) against live sockets, and reopens anything stranded — backoff 60s→15min with jitter, and it never permanently gives up. It exists because *any* missed path (a timer lost to a process death, an unhandled close) used to strand a session until a human pressed Connect. Warns once a session is down >5min, re-warning every 15min.
  - `reconcileBackoffMs()` returns a **floor, not a schedule.** `nextReconcileAt` is only ever tested by the 60s tick, so every delay rounds up to the next tick boundary and the ≤20% jitter pushes it past the boundary it would otherwise have landed on. Real spacing is ~120s, 180s, 300s, 600s, then ~16–18min — about one tick slower than 60/120/240/… reads. That is the intent; don't "fix" it by dropping the jitter or aligning the constants.
- **Two more closes are special-cased.** `restartRequired` (515) is a routine post-pair instruction, so it reconnects on a 1s floor without spending a ladder rung — budget capped at 3 and only refilled once a connection has held `STABLE_CONNECTION_MS`, or an open→515 flap loops forever. `connectionReplaced` (440) means another WhatsApp Web login took over: it stops dead at `disconnected` (deliberately not supervisor-eligible) because retrying fights the other session and repeated conflicts can get the number flagged. A `<conflict>` of a kind we don't know lands on `failed`, credentials kept, and is retried after 15 minutes: `failed` is restorable, so a restart or a rollback brings it back.
- **A 401 is not always a logout** (`close-reason.ts`). Only a refused login (`Connection Failure`) and `<conflict type="device_removed">` move the credentials aside. Baileys 7.3 also reports 401 for stream error 516, for unknown conflicts and for an HTTP 401 on the WebSocket upgrade. Those keep the login: if the pairing really is gone, the next login is refused and says so.
- **A socket only counts while it owns the handle.** `handleConnectionUpdate` takes the socket it was registered for and ignores events from any socket that is no longer `h.sock` (or is in `h.abandonedSocks`). Without that guard a dying socket's close nulls `h.sock` out from under the *live* one — and a stale 401 reaches `wipeAuthState()` and revokes credentials the live socket is still using.
- **`reconnectAttempts` must reset on manual `connect()` and `disconnect()`** (and does on `'open'`) — otherwise a user who hits the cap can never recover from the UI.
- **`shutdown()` and `disconnect()` MUST set `intentionalClose = true` before `sock.end()`.** Otherwise the close handler treats it as a drop, flips the DB row to `connecting`, and the next boot shows a phantom connecting state with no socket behind it.
- **`restoreAll()` restores `connected` + `connecting` + `failed`** (`RESTORABLE_STATUSES` in `wa-sessions/service.ts` — one definition, also used by the supervisor and `/api/health`). All three mean "credentials on disk are valid and the owner's intent is to be connected". It calls `resetOrphanQrPending()` first, which resets **only** `qr_pending` — a QR nobody is watching is genuinely dead. `disconnected` is an explicit user choice and `logged_out` had its auth dir revoked, so neither is restored.
  - This is the fix for the Aug 2026 incident: a heap-OOM death lands the row on `connecting` (GC thrash starves the keepalive, so the socket drops seconds *before* the process dies), and the old `clearOrphanConnecting()` rewrote that to `disconnected` and then restored only `connected` — so the session was unrecoverable by construction. WhatsApp was down 1h15m behind a green health check.
  - `connecting` rows keep their `lastError` on purpose. Blanking it destroyed the only record of why the socket dropped.
  - Restore and the supervisor both check `creds.json` exists first (ENOENT only — a transient EACCES/EIO must not de-register a session), so a credential-less row can't spend a pairing attempt emitting a QR nobody scans.
- Contact sync is **opportunistic and stateless**: `contacts.upsert`/`contacts.update` fire post-pair and each is upserted immediately. There is no "sync complete" event and no done-detection — don't build UI that waits for one.
- Interaction recency is captured the same way: `messaging-history.set` / `chats.upsert` / `chats.update` / `messages.upsert` feed a per-user `(jid, epoch-ms)` buffer (same debounce + hard cap as contact sync) flushed via UPDATE-only `recordInteractions()`. Handlers are synchronous extraction only — never retain chat/message objects (old-space is capped at 192 MB). Baileys timestamps arrive in **seconds** as `number|Long|null`; `waTsToMs()` normalizes. WhatsApp replays chat history only at pair time, so on an already-paired session this data accrues from live traffic — the scheduling-history fallback in `listRecent()` covers the gap.
- **Chat and message events may be LID-addressed** (`<n>@lid`) on a LID-migrated account, so every jid on this path is normalized to its phone form *before* the `isUserJid()` gate — synchronously from `key.remoteJidAlt` (messages) or `pnJid` (chats) where present, otherwise by queueing the primitives for `signalRepository.lidMapping.getPNsForLIDs()` and replaying the translated jid into the same buffers. **`remoteJidAlt` is trusted only when `!key.fromMe`**: it is the PN twin of the *sender*, not of the chat, so on a fromMe message synced from the phone it is the user's own number while `remoteJid` is the counterpart's LID — trusting it there mis-files the interaction under the user's own contact. `getPNsForLIDs` answers with a `:<device>` suffix, so results go through `jidNormalizedUser` or they fail the gate for the same reason the lid did. Gating first, as the original code did, silently dropped every `@lid` event — and since the pin sync emits a bare `{id, pinned, conditional}` with no phone form, that meant **no pin ever reached `wa_pinned_at`** on a migrated account. The queue is one FIFO drained by a single non-reentrant loop because `pendingPins` is latest-wins: resolving concurrently could replay a pin after the unpin that followed it. For the same reason an already-resolved **pin** is queued too (flagged `resolved`) whenever the queue is live — inline it would not be ordered against the queued entries at all. Interactions stay inline; a high-water mark is immune to reordering. No local lid→pn cache — `LIDMappingStore` already fronts the auth state with an LRU and coalesces lookups.
  - The queue is bounded by `LID_QUEUE_MAX = 2_000` as a heap backstop, not as a policy: past the cap entries are dropped and the *episode* logs one `debug` line (`lidOverflowed` latches until the queue drains), so a history replay can't turn the log into the leak. The drain also **discards its whole batch** when `!h.sock`, `h.tearingDown`, or `this.stopped` — checked before *and* after the `getPNsForLIDs` await, because `disconnect()` sets `tearingDown = true` before `sock.end()` but only nulls `h.sock` after it, and for the length of that await the socket check alone would let a late batch arm a debounce timer behind the final flush.
- The three **chat-shaped** events above (not `messages.upsert`, which carries no pin info) also mirror WhatsApp's pin state into `wa_pinned_at` via a second per-handle buffer, `pendingPins`, flushed alongside the interaction buffer by `flushPendingRecency()`. The field is read by key presence, never truthiness: **absent means "this event says nothing about pinning"** and must not touch the row, while a present-but-falsy value is a real unpin. **It must be `Object.prototype.hasOwnProperty.call(c, 'pinned')`, not `'pinned' in c`** — decoded `proto.Conversation` instances (history sync, and the buffered `chats.upsert`) inherit `pinned = null` from their prototype, so `in` is true for every chat in a history replay and would mass-unpin the contact list; real pins are always own properties. Inbound, `pinned` is only ever `number|null` seconds — 7.3.1's boolean pin site (`Utils/chat-utils.js:542`) builds an *outbound* patch and is never emitted back, so `pinToMs()`'s boolean branch is defensive, not a live path. The buffer is latest-wins, not max; see the data-model section. Logout deliberately leaves `wa_pinned_at` in place (unlike `avatarCache`, which is cleared): it is a last-known mirror still worth using for ordering, exactly like `last_interaction_at`, and a re-pair's history sync refreshes it. Pin events are the ones that **need** the LID translation above: `chat-utils.js:885-893` emits `{id, pinned, conditional}` and nothing else, so a LID-addressed chat arrives with no phone form attached and only the mapping store can attribute it.
- `getAvatarUrl()` resolves a contact's profile picture to a WA CDN URL (`profilePictureUrl(jid, 'preview', 5000)`) for the route to 302 to — the image is never proxied. Results are cached **per handle**, 6h for a hit and 10min for a miss; a miss covers a disconnected session and a privacy-hidden picture alike, and caching it is what stops every dashboard render from re-round-tripping a whole list. Errors resolve to null, never throw. The 5000 only bounds Baileys' IQ round trip — the pre-query awaits (tc-token, LID resolution) are unbounded — so the whole call is additionally raced against a 7s timeout that resolves null and caches the miss. The cache is capped at 1000 entries (cleared wholesale on overflow; contact counts make this a backstop, not a policy) and is cleared with the credentials on logout, since a new pairing may see different pictures. The route only 302s to a parseable `https:` URL; anything else takes the same 404 path as null.
- Only `^[0-9]+@s\.whatsapp\.net$` passes `isUserJid()`; groups (`@g.us`) are rejected at the router. Phone input is normalized by `libphonenumber-js` with **`ID` as the default region** (`0812…` and `62812…` both → `+62812…`).
- The `jid` stored on `wa_connections` is `normalizeOwnJid()`'d to a bare `+62…` phone string, not a real JID. Contact/recipient JIDs are the real thing.
- `BAILEYS_LOG_LEVEL` (default `silent`) surfaces Baileys' socket lifecycle in prod without a rebuild.

## Auth model

- Passwords → Argon2id (`lib/password.ts`), through a **global concurrency cap of 2** (`MAX_CONCURRENT_HASHES`). Argon2id is memory-hard by design — node-argon2's default `memoryCost` is 64 MiB per operation, allocated *natively*, so `--max-old-space-size` does nothing to bound it, and libuv's 4-thread default would let four concurrent hashes ask for ~256 MiB inside a 384 MiB container. Both entry points are reachable unauthenticated (`POST /api/auth/login`, 20 burst; `POST /api/invite/:token`, 10 burst), so bursting either could push the container past its cgroup limit. A SIGKILL is the one failure this box cannot absorb: it drops every WhatsApp socket and any key update not yet on disk, and there are no backups of a pairing. Excess work **queues rather than being rejected** — a slower login is fine, a dropped one is not — and the two rate limiters bound the queue depth. **Raise this only together with `mem_limit`.**
- Sessions → opaque random token in an HttpOnly cookie named `promitto_sid`, **HMAC-SHA256-signed** with `SESSION_SECRET` (`lib/cookie-signer.ts`), 30-day duration. Rotating `SESSION_SECRET` invalidates every session by design.
- `requireAuth`: `readSignedSessionId()` → `getSessionWithUser()` → reject if `user.disabledAt` → `touchSession()` → `setCsrfCookie()` → populate `req.user` / `req.session`. `touchSession()` slides `expiresAt` to `now + 30d`, and the CSRF cookie's `maxAge` is re-emitted on every safe-method request so the two TTLs never drift apart.
- **CSRF**: session-bound double-submit. `lib/csrf.ts` HMACs the session id with `CSRF_SECRET` into a non-HttpOnly `promitto_csrf` cookie (the frontend must read it); `requireCsrf` compares it against the `X-CSRF-Token` header with `timingSafeEqual` on every unsafe method. **Applied at router level** (`router.use(requireAuth, requirePasswordRotated, requireCsrf)`), so routes added later inherit it — keep it that way rather than gating per-route. `CSRF_SECRET` falls back to `SESSION_SECRET` when unset; set it distinct in prod to separate the HMAC keyspace.
- **Four** deliberate CSRF exemptions: `POST /api/auth/login` (no session exists yet), `POST /api/auth/logout` (a missing cookie must not strand a live server-side session — Safari ITP, privacy mode), and both `/api/invite` routes (same reason as login — there is no session to bind a token to yet).
- **Multi-device is supported on purpose.** Login does *not* revoke other live sessions — it only reaps that user's expired rows, inside one `sqlite.transaction().immediate()` with the insert. Admin actions (disable / delete / reset-password) still revoke everything; changing your own password revokes every session *except* the current one.
- `touchSession()` slides `expiresAt` but clamps it to `createdAt + ABSOLUTE_SESSION_MAX_MS` (90d). Without that ceiling a sliding window never expires, and since login no longer revokes other sessions, this cap **is** the bound on a leaked cookie.
- **Temp-password gate — dormant, deliberately kept.** `users.must_change_password` still exists and `requirePasswordRotated` still returns 403 `MUST_CHANGE_PASSWORD` on gated routes (`RequireAuth` redirects to `/app/settings`; `GET /api/settings/timezones` is **un**gated so the dropdown still populates). But **nothing sets the flag any more** — invite links replaced admin-issued temp passwords, and consuming one clears it. It is left in place rather than ripped out because this DB has no recovery path and it is the safety net if a password is ever issued directly again. Don't cite it as live behaviour; don't delete it either.

### Invite links (`modules/invites/`)

Create-user and admin reset both mint a single-use link (`${APP_URL}/invite/<token>`, 72h) instead of a password. The admin copies it out of the reveal modal and sends it over WhatsApp/Telegram — there is no mail transport.

- **The `invites` table stores only `sha256(token)`.** The raw token exists exactly once, in the response body of the issuing request. A session cookie is already access, but an invite row is the power to *set* a password — and with no backups, plus heap snapshots that dump memory to the bind mount, a leaked DB must not hand over every pending account. SHA-256 rather than Argon2 because the token is already 256 bits of entropy: nothing to brute-force, and Argon2 can't be indexed.
- `user_id` is UNIQUE, so **reissuing replaces** — the previous link dies. Expired rows are swept opportunistically on each issue; nothing else prunes the table.
- **Single-use is enforced by deleting the row** inside the same `immediate()` transaction that writes the password hash. Argon2 is async and better-sqlite3 transactions are synchronous, so the hash is computed *outside* the tx and the tx re-reads and re-checks the invite (existence, expiry, `disabledAt`) before committing. A `findValidInvite()` pre-check runs first purely so a doomed token doesn't cost an Argon2 hash.
- **Admin reset scrambles the old password** to random bytes nobody ever sees, then revokes sessions. If reset merely issued a link, the old credential would stay live until consumed — so resetting a *compromised* account wouldn't actually lock the attacker out. Don't "simplify" this to link-only.
- `POST /:token` asserts `Content-Type: application/json`. The route is necessarily CSRF-exempt and it signs the caller in, so a cross-site form POST of the *attacker's* invite token would otherwise land the victim inside the attacker's account. `express.json()` ignoring a form body is what blocks that today; the assertion is there so adding `express.urlencoded()` later can't silently open it.
- Lookup and consume return **one uniform 404** for missing, expired, consumed and disabled-user alike — an unauthenticated caller learns nothing.
- Separate per-IP buckets from login's (20/2s on GET, 10/10s on POST) so invite traffic can't drain the login budget. The tight POST limit isn't about guessing a 256-bit token: Argon2id is deliberately expensive and this box runs a 192MB old-space cap, so an unauthenticated endpoint that runs a KDF is a memory-exhaustion vector.
- **`APP_URL` must be right or every link is broken.** Prod compose defaults it to `https://wa.muhfaza.my.id`; dev points at the Vite port (5173), not the API port, since `/invite/:token` is a frontend route and Express only serves the SPA fallback in production.
- **`requestLogger` redacts the token out of the URL** (`middleware/logger.ts` → `redactUrl`), for both `/invite/<token>` and `/api/invite/<token>`. Without it the bearer token lands in Docker's `json-file` logs, which retain 50MB — far longer than the 72h the token is live — and anyone who could read a log line could set that account's password, defeating the entire reason the table stores only a hash. Link-preview fetchers make it worse: pasting an invite into a chat app has *its* servers GET the URL, so the token reaches the log before the human opens it. If you add another token-in-path route, extend `redactUrl` at the same time.
- Login is rate-limited by two in-memory token buckets (`modules/auth/rate-limit.ts`): per-IP 20 burst / 1 per 2s, per-email 5 burst / 1 per 30s. In-memory means **a restart clears them** and `TRUST_PROXY` must be on in prod or every request shares Traefik's IP.

## Frontend design system

Aesthetic: **"quiet utility ledger"** — warm paper + ink, deliberate typography, hairline borders instead of cards-with-shadows. Keep it that way.

- **Palette** (`tailwind.config.js`): `paper` / `paper-raised` / `paper-deep`, `ink` / `ink-soft` / `ink-muted`, `rule` / `rule-strong`, `accent` (olive — live/success), `accent-warm` (terracotta — destructive/failed), `amber-soft` (warnings). No `slate-*`, `emerald-*`, or `red-*` — use the tokens.
- **Fonts** are **self-hosted and subset** — `@font-face` blocks at the top of `index.css`, `.woff2` files in `src/assets/fonts/`. `font-display` → Fraunces, `font-sans` → Geist, `font-mono` → Geist Mono. Imported from `src/` (not `public/`) on purpose, so Vite fingerprints them into `dist/assets/` where they inherit the immutable 1-year cache header.
  - **Fraunces ships the ITALIC face only.** The roman face was 67KB of woff2 serving a single heading, and every display element in the app was already italic, so it was dropped and the last upright heading (`Dashboard.tsx`) was italicised. Anything using `font-display` must be explicitly `italic` — leave it off and it still renders italic (font matching finds the only face), just by accident. Adding a roman heading means re-adding a 67KB file; don't do it casually.
  - Optical size is baked into the subset. The old `font-variation-settings: 'opsz' 120, 'SOFT' 50` on `h1` is gone — `SOFT` was never in the requested axes and had been silently doing nothing for as long as it existed.
  - **Never add a `<link>` back to `fonts.googleapis.com`.** That stylesheet is render-blocking on a third-party origin: DNS + TLS + request before first paint, measured by Lighthouse at ~900ms, and it pulled 201KB of woff2 against the current 61KB.
- **Mono is reserved for machine-generated data**: raw timestamps, JIDs, phone numbers, cron expressions, emails, invite URLs. Never for prose, hints, error text, badge labels, or tab labels.
  - **Humanized timestamps are prose, so they are sans.** `Tomorrow · Wed 19 Aug · 08:50` and `in 1d 20h` (`lib/dates.ts` → `formatFriendly` / `formatCountdown`) render in `font-sans`; only the raw absolute form stays mono. Where a humanized value replaces a raw one, the exact timestamp survives as a `title` tooltip so nothing is lost. The Schedule page tables keep raw mono on purpose — they exist for scanning and auditing a list, where a column of aligned timestamps beats prose.
  - **`formatCountdown` shows TWO units under a week, and that is load-bearing.** It sits directly beneath `formatFriendly`, and a single truncated unit silently contradicts it: `Wed 19 Aug 12:11` → `Fri 21 Aug 09:06` is 1.87 days, which truncates to "in 1 day" while the date above plainly reads two days out. Carrying the residual (`in 1d 20h`) makes the two lines agree by construction. Don't "simplify" it back to one unit.
    - Past a week it collapses to one coarse, calendar-aware unit (`in 3 weeks`, `in 6 months`) — the second unit stops being actionable there, and the exact date is already on the line above.
    - That coarse unit is **rounded, not floored**, and the month/week branch is gated on the *unrounded* month count. Flooring is the same systematic understatement that caused the bug, and rounding months first would promote 25 days to "1 month". 25 days must read `in 4 weeks`.
    - It takes `zone` for the calendar branch only — month and year lengths depend on the calendar the reader is actually in.
- **Structure**: hairline rules (`border-rule`, `<hr>`) separate sections. Cards use `.ledger-card`; eyebrows use `.eyebrow` (both in `index.css`). No rounded-xl or drop-shadow defaults.
- **Motion**: CSS-only (`animate-fadeInUp`, `animate-ping` on pending WA status). Don't add framer-motion.
- **Icons are inlined SVG paths, not a package.** The recents pin marker is one Material Symbols `push_pin` path in `ContactQuickPick.tsx`, drawn upright and rotated `-45deg` at the call site (upright it reads as a generic marker; the tilt is what makes it WhatsApp's pinned-chat glyph). It is `text-ink-muted`, deliberately **not** `accent` — a mirrored pin is a neutral marker, not a status. Adding an icon dependency for the next glyph is a decision, not a default.
- **Avatars render initials *behind* the photo**, never as an on-error swap: the `<img>` is absolutely positioned over the initials and hides itself via `onError`, so a slow or missing picture degrades to initials with no broken-image glyph flash. `/api/contacts/:id/avatar` 404s identically for no photo, a privacy-blocked photo, and a disconnected session — all silent.

## Privacy & retention

The operator has root on the box and the scheduler must hold plaintext to send while the user
is offline, so **no app-level change hides message content from the operator** — don't add one
and don't let the UI imply otherwise. What this layer does instead is bound how much data
exists, for how long, and make all of it user-deletable. `/privacy` (public, registered before
the `*` catch-all and outside `RequireAuth`) states this plainly; keep it accurate if you
change what is stored.

- **Two `users` columns drive it**: `retention_days` (allowed 7/30/60/90/180, and there is
  deliberately **no unlimited option**) and `contact_sync_enabled` (default true —
  grandfathered ON, so this is honestly opt-*out*, not opt-in).
- **The retention default is `DEFAULT_RETENTION_DAYS = 180` in `retention.ts`, NOT the
  column's DDL default, which is still 60 and deliberately stale.** SQLite has no
  `ALTER COLUMN`, so raising the DDL default would make drizzle-kit rebuild `users`
  (create `__new_users` → copy → `DROP TABLE` → rename) underneath six cascading child
  tables, on a database with no backups — to change a value the single insert site never
  reads, because `createUser` passes it explicitly. Migration `0009` is therefore
  **data-only** (`UPDATE users SET retention_days = 180 WHERE retention_days = 60`). Don't
  "tidy" schema.ts to 180; it will generate the rebuild.
  - It started at 60. `0008` back-filled every existing account to that, and the default is
    retroactive, so arming the sweeper then would have hard-deleted 31 `sent_messages` rows
    and 34 finished one-off schedules. 180 was verified against a copy of the production
    database to make the first armed sweep a **no-op** — the oldest row was 121 days old —
    which is what made arming safe at all.
- **`modules/privacy/retention.ts`** sweeps every 6h plus once at boot, following the poller's
  singleton/re-entrancy idiom. It deletes `sent_messages` older than the cutoff and
  `scheduled_messages` where **`is_active = 0 AND schedule_type = 'once'`** older than the
  cutoff. Active rows and *every* recurring row survive regardless of age — a recurring
  schedule is live configuration, not history. **That predicate is the most dangerous line in
  the app**: widen it and you silently delete users' live schedules, and there are no backups.
  `scripts/test-retention-sweep.ts` asserts it; run it after touching retention.
- **`sweepUser` validates `retentionDays` itself** — non-negative integer or it throws. The
  column has no CHECK constraint, and a negative or `NaN` value future-dates the cutoff, which
  reads as "everything has expired". `0` stays legal: it *is* the user-initiated purge. The
  periodic sweeper additionally **skips** any user whose stored value isn't 7/30/60/90/180,
  logging a warning — unattended and destructive is not the place to guess.
- **Hard delete, not redaction.** A row kept with its text nulled still records who was
  messaged and when, which is the thing retention exists to stop keeping.
- **`/api/health` reports the sweeper** under a `retention` key: `lastStartedAt`,
  `lastCompletedAt`, `lastCounts`, `lastError`, `dryRun`, `running`. An empty pass logs at
  `debug` and production runs `LOG_LEVEL=info`, so without this a wedged 6h timer and six
  healthy zero-delete sweeps are indistinguishable — `lastCompletedAt` advancing is the proof
  it is alive. It follows the same conditional spread as `wa`/`mem` (omitted entirely if the
  getter throws, never `null`) and **must never influence `status`**, which stays driven by the
  DB ping alone because `deploy.yml` greps `"status":"ok"` to decide rollback.
- **`RETENTION_DRY_RUN`** makes the periodic sweep count and log without deleting.
  The feature shipped with `RETENTION_DRY_RUN=true` in `~/promitto/.env` and was armed on
  **2026-08-19** by removing that line, *after* migration `0009` raised the default to 180
  and a simulated armed sweep against a production copy reported 0 deletions. That order
  matters and is the reusable lesson: the default is retroactive and the boot sweep fires
  immediately, so arming at 60 would have destroyed 65 rows with no backups.
  Re-arm the flag before any future change that widens the delete predicate or lowers a
  default. `docker-compose.prod.yml` passes it through as `${RETENTION_DRY_RUN:-false}`,
  so the safe state is opt-in and forgetting the .env line arms it rather than disabling it.
  `sweepUser(id, days, { dryRun: false })` overrides it, and the user-initiated purge pins it
  false on purpose — an operator flag must never turn "delete my data" into a silent no-op
  that still reports counts.
- **Contact syncing is gated at three write sites** in `manager.ts`, not one: the
  `recordInteractions` and `recordPinStates` flushes (one `isContactSyncEnabled` read per
  flush, so the two can't disagree mid-drain) and the `upsertSynced` flush. In all three the
  **buffer is drained before the gate is checked** — Baileys keeps streaming regardless of our
  setting, so an early return *or a throw* above the clear grows the buffer for the life of the
  process. Every one of the three `isContactSyncEnabled` reads is also **wrapped in a
  try/catch**: all three run from timer callbacks, so a DB exception there reaches `main.ts`'s
  process-wide `uncaughtException` handler and shuts the server down. A failed read drops that
  batch rather than stranding it or persisting on an unknown toggle.
  Incoming `messages.upsert` feeds recency through the same flush, so it needs no fourth gate.
- **`purgeSynced` also nulls `last_interaction_at` and `wa_pinned_at` on the remaining manual
  contacts.** Deleting only `source = 'synced'` rows would leave a record of who the user talks
  to and when, after they asked for it to be gone.
- **Account deletion is user-reachable and unrecoverable**: password + typed `DELETE`, refused
  with 409 for the last superuser, then a best-effort `disconnect(userId, { logout: true })` to
  unlink the device from the phone (failure logs and continues — WhatsApp must never block the
  delete), `sessionManager.purgeAuthState(userId)`, and only then the DB cascade.
  - **The admin path does the same teardown.** `DELETE /api/users/:id` (`users/routes.ts`) runs
    the identical disconnect → purge → delete sequence, and is `async` for it. It used to call
    `deleteUserById` alone, which left the deleted user's Baileys creds in `SESSIONS_DIR`
    forever, their device still linked to their phone, and a live socket in memory for an
    account that no longer existed. If you change one path, change both.
  - **Filesystem before the DB row, and the order is load-bearing.** A crash between the two
    has to leave something inconsistent: this way the account is still there with its pairing
    gone, which the user fixes by re-pairing or deleting again. The reverse leaves Baileys
    credentials on disk with no row pointing at them, no retry path, and nothing that ever
    prunes them. Don't reorder it back to "cascade, then purge".
  - The last-superuser check is enforced **inside** `users/service.ts`'s `deleteSelf`, which
    re-reads the role and re-counts within one `sqlite.transaction().immediate()`. The route's
    own check is a cheap early exit only: it is separated from the delete by an awaited
    WhatsApp logout and the auth-state purge, so two concurrent self-deletes could otherwise
    both pass it and leave the instance with nobody who can manage users. Because the purge now
    runs first, a 409 from `deleteSelf` means the credentials are already gone and that user
    must re-pair — the price of the ordering above, and it needs two concurrent deletes to
    happen at all.
  - **`countSuperusers` counts only `role = 'superuser' AND disabled_at IS NULL`.** A disabled
    superuser is rejected by `requireAuth` and cannot re-enable themselves, so counting them
    would let superuser A disable superuser B and then delete themselves — guard sees two,
    instance ends up with no usable superuser and no signup path. `scripts/test-superuser-guard.ts`
    asserts it.
  - **`purgeAuthState` removes `sessions/{userId}` *and* every `{userId}.revoked-*` sibling**,
    matched by plain string comparison on the directory listing (never a regex built from an
    id). Deletion is the only path that erases credentials: `wipeAuthState` deliberately
    *renames* rather than deletes, because the 401 that triggers it is not always trustworthy
    and there are no backups — so those copies accumulate, and nothing else prunes them. Don't
    "fix" `wipeAuthState` into an `rm`; the pruning belongs where the user explicitly asked for
    everything to be gone.
- **The three password-confirming settings routes share one per-user token bucket**
  (`modules/settings/rate-limit.ts`): `POST /password`, `POST /purge-data` and
  `DELETE /account`, 3 burst with one token back every 30s, 429 `rate_limited` on exhaustion.
  Each of them runs Argon2id, which allocates ~64 MiB **outside the V8 heap** per verify, on a
  container capped at `mem_limit: 384m` — a handful of concurrent calls was enough to OOM the
  process and take the paired WhatsApp session and the scheduler with it. One shared bucket,
  not three: the cost is per verify, so separate budgets would multiply the thing being
  bounded. Keyed by user id because all three sit behind `requireAuth`. Mounted per-route, not
  on the router — the cheap settings writes must not spend an Argon2-sized budget.
- **Stored IPs are coarsened** to `/24` (v4) or `/48` (v6) by `lib/ip.ts` before they reach
  `sessions.ip`, inside `createSession()`, so callers pass the full address. The login rate limiter still buckets on the full `req.ip` — it is in-memory
  and never persisted. Parsing is strict and every failure returns `null`: octets must be 1-3
  ASCII digits ≤255 (`Number()` would accept `0x10` and `+1`), only one `::` is legal, and
  bracketed/port forms are handled explicitly. Zone ids are **IPv6-only**, so a `%` on an IPv4
  (or IPv4-mapped) address rejects rather than being stripped — `1.2.3.4%x` is not an address
  we understand, and `1.2.3.0/24` would be an invented answer. A `null` is safe to store; an invented
  prefix looks exactly like a real network. `scripts/test-ip-anonymize.ts` asserts it.
  **The `/privacy` page deliberately says nothing about IPs.** It used to describe this
  coarsening, which is true of `sessions.ip` but read as a promise about the whole system —
  Traefik, one hop up, keeps full client IPs in its own access log with no rotation. Rather
  than explain that distinction on a page nobody reads twice, the claim was removed. Don't
  re-add it: any sentence about IP handling there is only honest if it also covers the proxy.

## Versioning & the update check

Semver in both `package.json` files, kept in lockstep, with a matching `vX.Y.Z` git tag and a
GitHub release. **The release is what the check compares against** — bumping `package.json`
without tagging leaves every instance reporting "unknown" forever.

### Cutting a release

Four steps, and **skipping either of the last two silently breaks the feature** rather than
failing loudly. There is no automation for this and no CI check that the tag exists.

1. Bump `version` in **both** `backend/package.json` and `frontend/package.json` to the same
   value, in the PR that ships the change.
2. Merge to `main`. The deploy workflow builds and ships it; the running instance now reports
   the new version.
3. `git tag vX.Y.Z <merge-sha> && git push origin vX.Y.Z` — the tag must match the
   `package.json` value, with a `v` prefix. `compareVersions` strips the `v`, so `v1.0.0` and
   `1.0.0` compare equal; anything else compares as unparseable, i.e. "no update".
4. `gh release create vX.Y.Z --title ... --notes ...`. **A tag alone is not enough** —
   `/repos/:owner/:repo/releases/latest` only sees published releases, so a tagged-but-unreleased
   version leaves every instance reporting "unknown".

Instances cache for 6h, so a fresh release is not visible in Settings immediately. Restarting
the container clears the cache if you want to check it now.

`releases/latest` also ignores drafts and prereleases, so marking a release either way means
instances keep pointing at the previous one — which is the correct behaviour, but only if you
meant it.

- `modules/version/service.ts` reads its own version from `backend/package.json` at import
  (baked into the image, so it cannot change under us) and its commit from `GIT_SHA`, a build
  arg the Dockerfile declares **last** — it changes on every push, and anything below a build
  arg is rebuilt when that arg changes. `deploy.yml` passes `${{ github.sha }}`.
- **The comparison runs on the server, not in the browser.** `connect-src` is `'self'`, and
  loosening it so every browser could call `api.github.com` would hand GitHub one request per
  user — plus their IP — for a fact the server can fetch once every six hours. The route serves
  the cached answer and refreshes behind the response, so a slow or dead GitHub can never make
  Settings hang.
- **`updateAvailable` is `boolean | null`, and the `null` is load-bearing.** It means "we have
  not managed to ask", which the UI renders as *unknown* — not as *up to date*. A check that
  fails silently into reassurance is worse than no check.
- Failures back off for 30 minutes and log at `debug`. GitHub allows 60 unauthenticated calls
  an hour **per IP**, and this box shares its address with everything else on it, so a
  hard-failing check must not spend that budget. The whole call is additionally bounded by a
  5s `AbortController` — a hung socket would otherwise pin a timer and its buffers inside a
  384MB container.
- `compareVersions` lives in **`lib/version.ts`, not the module**, so it stays pure and
  directly testable; the module pulls in `env` and the network. It is deliberately not a semver
  library: unparseable input returns `0`, which reads as "no update" rather than nagging
  forever over a tag nobody anticipated. `scripts/test-version-compare.ts` asserts it,
  including that segments compare **numerically** — `0.10.0` must beat `0.9.0`.
- `UPDATE_CHECK=false` disables the outbound call entirely. It is the only outbound request
  this app makes that is not to WhatsApp, so an air-gapped host should not have to patch code
  to stop it — and `/privacy` discloses it, which it must stay accurate about.

## Scope — do not expand

- **Single instance.** Never run replicas. If you outgrow one VPS, rewrite (Redis + BullMQ + leader election) — don't retrofit.
- **Text messages only.** No media, templates, broadcasts, or groups.
- **One WhatsApp number per user**, enforced by the `wa_connections` primary key.
- **No signup, no password recovery, no email flows.** Superuser-provisioned only. The admin never sees a user's password: create and reset both mint a single-use **invite link** the admin shares out-of-band (there is no mail transport, deliberately). Superuser reset is CLI-only. Google SSO was considered and rejected — a hard dependency on Google inside an explicitly self-hosted app, for a marginal trust gain at friends-only scale.
- **Hard sends are warnings, not caps.** The UI warns at ≥10 pending or on any recurring create — it never blocks.

## Production

Single container behind Traefik v3.2 on the shared external `web` network, TLS via the `le` certresolver, HSTS middleware, `TRUST_PROXY=true`. The image builds the frontend and backend in separate stages and runs as `node`; the entrypoint runs `db:migrate` then `node dist/main.js`. Everything stateful is the `./backend/data` bind mount: `promitto.db` (WAL) plus every user's Baileys auth state.

**Responses are gzipped in Express, and must never be brotli'd.** `compression` sits high in `createApp()` — above `express.json`, both `express.static` mounts and every router, because it works by wrapping `res.write`/`res.end` and anything registered earlier escapes it. It covers the API deliberately, not just static: `/assets` is `immutable`, so after a first visit the only bytes still moving are `/api/scheduler` and `/api/contacts` JSON.
- `compression@1.8` **prefers brotli whenever the client offers it**, which is wrong here twice over — measured on the real bundle, brotli at its default quality (4) emitted 103,333 bytes against gzip's 102,674 (*larger*), while allocating a multi-megabyte window per concurrent stream. Those buffers live **outside the V8 heap**, so `NODE_OPTIONS` does not bound them and they land straight against `mem_limit: 384m`. Don't "upgrade" it.
  - `preferGzip` in `server.ts` enforces that by **replacing** `Accept-Encoding` with the single encoding we intend to send, not by deleting the `br` token from it. Subtracting the token looks equivalent and isn't: `*`, `BR, gzip` and `*;q=1, br;q=0` all still selected brotli, and the last is the dangerous one — the client had explicitly *forbidden* brotli and token-removal deleted the prohibition. Decide what we will send; don't try to subtract what the client may not have sent.
  - `shouldCompress` skips **206 / `Content-Range`** responses. `express.static` advertises `Accept-Ranges: bytes`, and compressing a byte-slice leaves `Content-Range` describing raw offsets the payload no longer has.
- The SSE stream survives this only because `/api/wa/events` sets `Cache-Control: no-transform`, which `compression` honours by skipping the response. Remove that header and WhatsApp pairing hangs with no QR and no error.
- The deploy gate is unaffected: `deploy.yml` probes `/api/health` with plain `curl` (no `Accept-Encoding`), and the response is under the 1024-byte threshold anyway.

**Security headers** are set in `middleware/security-headers.ts` (CSP, COOP, XFO, nosniff, Referrer-Policy) — HSTS stays on Traefik where TLS terminates. `script-src` is `'self'` with no nonce because the Vite build emits no inline `<script>`; `style-src` needs `'unsafe-inline'` for React's inline `style` props. **`img-src` is deliberately loose (`https:`)** — `GET /api/contacts/:id/avatar` 302s to whatever host Baileys returns for a profile picture, so pinning an origin would make avatars vanish silently the day WhatsApp moves them.

**Deploys are automated.** Pushing to `main` (anything but Markdown) runs `.github/workflows/deploy.yml`: build on the runner → rotate `promitto:deploy` to `promitto:previous` → `docker save | gzip | ssh 'docker load'` → scp the compose file → `up -d` → `deploy/check-health.sh`, rolling back to `promitto:previous` unless the app is healthy with as many WhatsApp sessions connected as before the restart. That number is read first (`deploy/count-sessions.sh`) and the deploy stops if it can't be; to deploy while the app is down, run the workflow by hand with `skip_whatsapp_check`. `workflow_dispatch` deploys the current `main` on demand.

Deployed at `~/promitto` on the personal VPS. **Read `../CLAUDE.md` (and `~/CLAUDE.md` on the server) before touching the deployment** — that is where host-level rules live; don't duplicate them here. Promitto-specific points:

- **`docker-compose.prod.yml` has no `build:` key on purpose.** The box has ~960MB RAM and Node builds have been OOM-killed on it. `up -d --build` will fail, and that is the guard working — build elsewhere for `linux/amd64` and ship the image in. `mem_limit: 384m` matches how every other service on the box is capped.
- The container holds a **live paired WhatsApp session**, and every deploy restarts it — but that does **not** normally cost a re-pair. The pairing lives in `backend/data/sessions/{userId}/` on the bind mount and outlives the container; only the socket is disposable. Measured 2026-08-11 on a real `up -d --force-recreate`: `SIGTERM` → `Closed cleanly.` in 389ms (40s `stop_grace_period`, unused), then `wa session restored` **13.3s** after the new container started. So the true cost is ~13s of WhatsApp downtime with no phone interaction. Batching merges is still sensible, just not urgent.
  - This works because `shutdown()` deliberately **does not write status** — the row stays `connected`, which is one of the `RESTORABLE_STATUSES` the next boot restores. Do not "tidy up" `shutdown()` by having it mark rows disconnected: `disconnected` is read as a deliberate user choice and is *not* restorable, so that silently breaks QR-free restore, and nothing will fail until the next deploy.
  - A QR re-pair is only needed when the restore *fails*. Real causes: a 401 `loggedOut`, corrupt or partial auth writes, unlinking the device from the phone, or two sockets sharing one set of creds.
  - **`wipeAuthState()` renames, it does not delete.** A 401 moves the auth dir to `<dir>.revoked-<timestamp>` rather than `rm -rf`ing it. Given there are no backups, a spurious 401 used to mean permanent, unrecoverable credential loss; now the directory can be renamed back. Nothing prunes those — they accumulate, deliberately. Delete one only when you're sure the session is genuinely gone.
  - A SIGKILL mid-save can leave the login only in `creds.json.bak`. Baileys 7.3 reads it from there; an older image doesn't, and loses the pairing. That is why the process is tuned to stay inside the cgroup rather than get OOM-killed (see `NODE_OPTIONS` below).
  - ⚠️ **That last cause is why blue-green / zero-downtime deploys are not an option here** — they would cause the very failure they're meant to avoid. Overlapping containers would share the Baileys creds (WhatsApp treats concurrent use as a conflict and can invalidate the session) and both would run the scheduler poller, double-sending every due message. Accept the ~13s. The only real fix is splitting the session holder into its own long-lived container, which is a rewrite and out of scope — see "Scope — do not expand".
- **Log rotation is a per-service compose key (`json-file`, `max-size: 10m`, `max-file: "5"`), deliberately not `/etc/docker/daemon.json`.** A daemon-level default needs the Docker daemon restarted, which bounces *every* container on the box — the live paired WhatsApp session and Traefik included. The compose key costs one promitto restart, on our schedule. Before this there was no rotation anywhere and container logs grew unbounded; 50MB is months of history at 288 telemetry lines/day. Any new service on this box needs its own `logging:` block — there is still no host default.
- **There are no backups — none scheduled, and the deploy takes none.** Removed deliberately on 2026-08-10 at the owner's instruction; the archives and the cron are gone. `deploy/backup.sh` still exists as a manual tool if you ever want a snapshot, but nothing invokes it.
- **Rolling back past Baileys 7.3 needs a stop and a check of `creds.json`.** An older image reads only `creds.json`; if 7.3.1 was killed mid-save the login is in `creds.json.bak`, and the old image would replace it with a new, unpaired identity. `deploy/restore-auth.sh` repairs that with the container stopped: `deploy.yml`'s rollback step runs it, and a rollback by hand has to as well (README, "Manual rollback").
- **Rolling the image back does not roll the schema back, and there is nothing to restore from.** A destructive or non-backward-compatible migration is therefore unrecoverable — it takes the accounts, contacts, schedules, and every paired WhatsApp session with it. This raises the bar on migration review considerably; treat it as the primary risk in any schema change.
- Losing `sessions/{userId}/` costs that user a re-pair; losing `promitto.db` costs all accounts, contacts, and schedules.

### Memory — the Aug 2026 heap deaths

The process died of `FATAL ERROR: Reached heap limit` every ~72h. Diagnosis, so nobody re-derives it:

- **V8 sizes its heap from *host* RAM, not the cgroup.** On this 965MB box it picked ~259MB — *below* `mem_limit: 384m`, so Node self-aborted before Docker's limit ever applied and `docker inspect` reported `OOMKilled: false`. The memory problem was invisible from outside the container. `--max-old-space-size=192` (the first of three flags in `NODE_OPTIONS` — see below) now pins it: deterministic, and low enough that native allocations (Node baseline, new-space, better-sqlite3, the `baileys-core` WASM linear memory) stay inside 384m. Raise it and `mem_limit` together, never alone.
- **The actual churn was `chmodAuthState()`**, which walked the *entire* auth dir on every `creds.update` — ~10k files in production, measured at 801ms and +18.5MB per run, ~6 runs/hour. It's now once per directory per process (`sweptAuthDirs`), with only `creds.json` re-chmodded per save. The memory was always reclaimed, so this was allocation churn and old-space fragmentation rather than a classic retention leak.
- Ruled out with evidence: the SSE endpoint tears down both its listener and its ping interval on `req`/`res` close (and no `MaxListenersExceededWarning` ever appeared), rate-limit buckets evict, the contact buffer is capped at 200. Known upstream Baileys leaks in the rc line don't apply — the app is text-only, and while it now does subscribe to `messages.upsert` (recency capture, added with recent contacts), the handler is synchronous extraction only and retains nothing but a jid and an epoch-ms number.
- Still unproven: whether a slow ~2.7MB/h retention leak also exists — but the instrumentation to settle it **is already armed**, so the next crash answers it. `NODE_OPTIONS` in `docker-compose.prod.yml` carries three flags, not one: `--max-old-space-size=192 --heapsnapshot-near-heap-limit=1 --diagnostic-dir=/app/backend/data`. V8 dumps a full heap the instant before it aborts, and `--diagnostic-dir` is what makes the file survive the container — the default is CWD (`/app/backend`), which dies with it. **This matters much less now** — a crash no longer strands the session, because boot restore and the supervisor recover it automatically.
  - ⚠️ The snapshot lands on the **bind mount** and is up to ~195MB. `=1` is per *process* lifetime, so `restart: unless-stopped` means a crash loop writes one per restart; nothing prunes them, and nothing warns. It is written 0600 and contains everything in memory — message text, session cookies, Baileys keys. **Treat it like the DB, not like a log**: analyse it, then delete it, and never let one into a backup tarball or a paste.
- Telemetry is the other half: `lib/memory-monitor.ts` logs one `info` line every 5 minutes (288/day, sized to fit the rotation above) carrying `rssMb`, `heapUsedMb`, `heapTotalMb`, `externalMb`, `arrayBuffersMb`, `heapSizeLimitMb`, `mallocedMb`, `peakMallocedMb`, `detachedContexts`, `heapUsedPct`, `gcPct`, `gcMajorPct`, `gcCount`, `gcMajorCount`, `waSessions`, `uptimeSec`, `windowSec`. `detachedContexts` climbing monotonically is the retention tell; `gcPct` is the fraction of *that window* spent in GC (counters zero every tick — a since-boot average flatlines and would have shown nothing over 72h). Warnings are **armed once per metric and re-armed only on recovery**, so a sustained bad state is one line, not one every 5 minutes: `heapUsedPct > 0.85` immediately, `gcPct > 0.25` on two consecutive ticks. There is no immediate first tick (a millisecond-long window has a meaningless `gcPct`), the interval is `unref()`'d so observability can never be why the process won't exit, and the WA session count is passed in as a **getter** — `lib/` never imports `modules/`, and importing `sessionManager` here would put a cycle one careless import away.
- The `lid-mapping` cache in Baileys has no entry cap; we empty it hourly. At about 3.5MB for the largest account it probably never explained the slow climb to 72MB. Still unpruned: one small lock per auth file (`fileLocks`), about as much again.
- **Dependencies must not write objects to the console.** Up to Baileys 7.0, libsignal printed whole Signal sessions, private keys included, through `console.info`, and they sat in the container log. 7.3 prints nothing, but any update of any package can bring such a line back unnoticed. `lib/quiet-console.ts` keeps only the text, and `main.ts` calls it before any socket opens.

## Breaks silently if you miss it

- `SESSION_SECRET` must be ≥32 chars — the zod env schema `process.exit(1)`s at boot otherwise, and there is no other validation layer. `CSRF_SECRET` has the same floor but is **optional** and falls back to `SESSION_SECRET`, so an existing deployment without it still boots.
- The service worker (`frontend/public/sw.js`) must **never** cache `/api/*`: stale scheduler state is worse than none. It keeps one whole build, page saved last, so a saved page never points at files that are gone, and opens it when the network takes longer than 3s. Nothing in it changes per deploy.
- **A tab left open across a deploy still runs the old build**, whose lazy `/app/wa` chunk no longer exists on the server. `lib/load-page.ts` reloads once when a chunk is missing, then shows a message. Don't remove the once: that is what prevents a reload loop.
- Empty Zustand generic arg trips the eslint empty-type rule — use the v5 curried form: `create<State>()((set) => …)`.
- Drizzle 0.36.x index API: return a plain object from the table callback, `(t) => ({ idx: index(...) })`, not an array.
- Traefik's `exposedByDefault=false` means the `web` network and the labels must both be present, or the container simply isn't routed.
- **`POST /api/wa/link-code` never touches an account that is or may be linked** (`pairing-code.ts`): unreadable credentials count as linked, nothing is written until the phone has confirmed, and there is no automatic retry, because repeated code requests can get a number flagged. The request names the browser "Chrome", because WhatsApp reportedly refuses names it doesn't know, so Promitto may show up as "Chrome (Mac OS)" under Linked devices.
- **`stop_grace_period: 40s` must stay above `SHUTDOWN_TIMEOUT_MS = 30_000` in `main.ts`.** Docker's 10s default would SIGKILL mid-teardown, cutting off sends in flight, which the next boot has to repeat, and a save of the WhatsApp login. Raise one and you raise the other. `BOOT_RESTORE_TIMEOUT_MS` is the same 30s on the boot side, racing `restoreAll()` so a wedged pairing can't hold the poller back.
- **`clearUserStores()` in `stores/auth.ts` is load-bearing**, not tidiness: leaving a session is an SPA transition with no reload anywhere, so anything it misses is shown to the next user on the same tab. Logout, account deletion and an expired session all go through it. Any new store that caches per-user data must be reset there.
- `@inquirer/prompts` needs a TTY — anything piping stdin must use the `scripts/test-*` helpers instead.
- **`backend/.env` must exist before any `docker compose` command**, including `typecheck` and `lint` — the dev compose file declares `env_file`, so compose aborts before your command runs if it's missing. `cp backend/.env.example backend/.env` first. To check types without one: `docker build -q -t promitto-backend-check -f backend/Dockerfile.dev backend && docker run --rm promitto-backend-check sh -c "npm run typecheck && npm run lint"`.
- **`AppHeader` owns the SSE stream and is mounted by the `AppLayout` layout route**, so it survives navigation and its subscribe effect runs *once per page load*. That is the point — rendered per-page it reopened the stream on every route change. The consequence: nothing remounts it, so anything that needs the stream re-opened must go through the store, which is why the give-up path releases the `subscribed` guard and the header shows an explicit **Reconnect** button.
- **The event stream does not survive a deploy by itself.** `EventSource` gives up for good on any answer that isn't a 200, and the proxy sends those while the container restarts. `api/sse.ts` opens a new one, says "(old)" after 30s without a connection, and `hooks/useCatchUp.ts` keeps trying and reloads what failed once Promitto answers again.
- **The SPA fallback refuses paths whose last segment contains a dot.** Without that it answered `/robots.txt` with `index.html`, which a validator then read as 26 broken directives, and made every `/.env` probe look like a hit. It also answers `HEAD`, not just `GET` — it used to 404 on `HEAD /app`, which is enough to make an uptime monitor report the site down.
- **Route splitting is deliberately limited to `/app/wa`.** It is the only `qrcode` import site, worth ~10KB gzip. Lazy-loading the other six routes was measured at ~3.5KB more and rejected — don't add Suspense boundaries expecting a win.
