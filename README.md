# ai-drop-telegram (Nexus Drop, Telegram-backed)

Temporary file sharing with **Telegram as the storage server** and a
**Cloudflare Worker as the coordinator/download relay** — uploads can go
browser → Telegram directly on the visitor's own bandwidth. No VPS, no
Render, no disk, no bandwidth bill.

Uploads have two modes (`UPLOAD_MODE` in `frontend/config.js`):

```
direct / auto (default): the visitor's own connection carries the bytes
Browser ──19 MB parts, straight to api.telegram.org──▶ Telegram storage channel
   │                                                          │ channel_post
   │ lease bot token (PIN) + poll status                      ▼ webhook
   └────────────────────▶ Cloudflare Worker ◀─────────────────┘
Browser ◀──share link─── Cloudflare Worker ◀──getFile─── Telegram storage channel
                              │
                              └── D1 database (metadata only, hashed tokens)

worker: parts relay through the Worker (token never reaches the browser)
Browser ──19 MB parts──▶ Cloudflare Worker ──sendDocument──▶ Telegram storage channel
```

In `auto` mode parts go direct first; any part not confirmed via the
webhook after retries falls back to the Worker relay. Downloads always
stream through the Worker (see "Why downloads still go through the
Worker" below). No VPS, no Render, no server relaying upload bytes in
direct mode.

Drag a file in → it is split into parts and uploaded to your
Telegram storage channel → you get a direct share link → anyone with the link
downloads the reassembled file through the Worker → when the timer
(1h / 6h / 24h / 7d) expires, the link dies and a cron job deletes the
part messages from the channel.

**Big files up to 2 GB** use the second mode: send the file to the bot
inside the Telegram app, the bot copies it to the channel and replies
with an expiring share landing link (see "Bot-app big-file mode" below).
With a **public** storage channel, video/photo/audio files also get a
**proxy browser download** — the Worker streams the file itself so
downloaders never see the actual `t.me/<channel>/<message>` link and
need no Telegram account. No VPS and no session string either way.

## Why parts of 19 MB?

Telegram's Bot API lets a bot **upload** documents up to 50 MB but only
**download** them (`getFile`) up to **20 MB**. So every file is split into
**19,000,000-byte parts** (safely under 20 MB however Telegram counts it),
each part is one document message in the channel, and the Worker streams
them back in order on download. The original file is never stored whole
anywhere except the uploader's and downloader's devices.

## What's in here

| Path | What |
| --- | --- |
| `worker/src/index.js` | The whole backend: upload API, download streaming (HEAD + Range), expiry cron. Plain JS, no build step, no dependencies. |
| `schema.sql` | D1 tables: `files` + `parts` (drag-drop) and `bot_files` (bot-app big files). Safe to re-apply to an existing database (`IF NOT EXISTS`). |
| `wrangler.toml` | Worker config: D1 binding, cron trigger, vars. No secrets. |
| `frontend/` | Your existing Nexus Drop UI (`index.html` / `style.css`, lightly touched) with a new `app.js`: part uploads with aggregate progress and retries, direct-to-Telegram mode with webhook confirmation polling, PIN prompt, DELETE button in history. `config.js` holds `API_BASE` + `UPLOAD_MODE`. |
| `test/worker.test.mjs` | Unit + mock integration tests (`npm test`). |

## Setup (one time, ~15 minutes)

You need: a Telegram account and a free Cloudflare account.

### 1. Create the bot

1. In Telegram, open **@BotFather** → `/newbot` → pick a name and username.
2. Copy the **bot token** it gives you. Treat it like a password — it only
   ever goes into a Cloudflare secret (step 4), never into code or GitHub.

### 2. Create the storage channel (public for proxy download)

1. Telegram → New Channel → name it e.g. `ai-drop storage`.
   - **Public** (with a hard-to-guess username) is **required for proxy
     download**: the Worker reads the public post embed page server-side
     and streams the file, so downloaders never see the channel link.
     But understand: **every stored file is visible to anyone who finds
     the channel itself**, no matter how hard the username is to guess —
     the proxy hides the link from share recipients, it does not make a
     public channel private. Files are deleted from the channel at
     expiry (see deletion timing below), which bounds the exposure.
   - **Private** also works for everything except proxy download
     (drag-drop + bot delivery only, `CHANNEL_USERNAME` left empty).
2. Open the channel → Administrators → Add Admin → add your bot.
3. Give it **Post messages** and **Delete messages** permissions.
   (Post is what lets it upload parts; Delete is what lets expiry cleanup
   remove them.)

### 3. Find the channel ID

Channel IDs look like `-1001234567890`. Easiest way:

1. Post any message in the channel yourself.
2. Open this URL in a browser (replace `<TOKEN>` with your bot token —
   don't share this URL with anyone):
   `https://api.telegram.org/bot<TOKEN>/getUpdates`
3. Find `"channel_post"` → `"chat"` → `"id"`. That negative number is your
   `CHAT_ID`.

(Alternative: forward a channel message to @userinfobot and read the
forwarded-from chat id.)

### 4. Deploy the Worker

Install Wrangler (Cloudflare's CLI) if you don't have it — or just use
`npx wrangler ...` everywhere below, which downloads it on demand:

```bash
cd ai-drop-telegram
npx wrangler login                       # opens browser, authorize
npx wrangler d1 create ai-drop           # prints a database_id
```

Paste that `database_id` into `wrangler.toml`, and set `CHAT_ID` there to
your channel id from step 3. Also set `ALLOWED_ORIGINS` to wherever you
host the frontend (default is `https://shadowninja024.github.io`).
For bot-app big-file mode also set in `wrangler.toml`: `BOT_USERNAME`
(your bot's username, no `@`), `ALLOWED_UPLOADER_IDS` (your Telegram
user ID — send `/myid` to the bot after deploying to discover it, then
add it and redeploy), `CHANNEL_USERNAME` (**required for proxy
download** — your public channel's username, no `@`), and
`PUBLIC_BASE_URL` (your Worker URL).

```bash
npx wrangler d1 execute ai-drop --remote --file=./schema.sql
npx wrangler secret put BOT_TOKEN        # paste the BotFather token
npx wrangler secret put UPLOAD_PIN       # REQUIRED for direct upload (it
                                         # gates the bot-token lease);
                                         # pick a PIN only you know
npx wrangler secret put WEBHOOK_SECRET   # any long random string you invent
# Optional, for FAST MTProto website upload (see "Fast MTProto upload"):
npx wrangler secret put TG_API_ID        # from my.telegram.org (below)
npx wrangler secret put TG_API_HASH      # from my.telegram.org (below)
npx wrangler deploy
```

Deploy prints your Worker URL, e.g.
`https://ai-drop-telegram.<your-subdomain>.workers.dev`.
Open it — you should see `{"status":"ok", ...}` (including
`"directUploadLease":true` once `UPLOAD_PIN` is set, and
`"mtprotoUpload":true` once `TG_API_ID`/`TG_API_HASH` are set).

### 4b. Register the bot webhook (required for direct/auto + bot-app mode)

Direct-uploaded parts are confirmed through Telegram webhook updates, and
bot-app big files arrive as private-chat `message` updates with
`callback_query` expiry buttons — so point the bot at your Worker once. Replace `<TOKEN>`, the Worker URL and
`<WEBHOOK_SECRET>` (the exact value you set above), then open/run:

```bash
curl "https://api.telegram.org/bot<TOKEN>/setWebhook" \
  -d "url=https://ai-drop-telegram.<your-subdomain>.workers.dev/telegram/webhook" \
  -d "secret_token=<WEBHOOK_SECRET>" \
  -d 'allowed_updates=["channel_post","message","callback_query"]'
```

You should get `{"ok":true,"result":true,...}`. Notes:

- Setting a webhook disables `getUpdates` for this bot (that's fine —
  step 3 is already done; use a dedicated bot for ai-drop anyway).
- If you skip this step, direct parts still land in the channel but are
  never confirmed: `auto` mode retries, then falls back to Worker relay
  (leaving unconfirmed duplicate part messages in the channel to delete
  manually), and `direct` mode fails with a clear error. `worker` mode
  does not need the webhook at all.
- To check/remove later: `.../getWebhookInfo`, `.../deleteWebhook`.

### 5. Point the frontend at the Worker

Edit `frontend/config.js`:

```js
window.NEXUS_CONFIG = {
  API_BASE: 'https://ai-drop-telegram.<your-subdomain>.workers.dev',
  MAX_FILE_SIZE_MB: 400,
  UPLOAD_MODE: 'auto', // 'direct' | 'worker' | 'auto' (see below)
  BOT_USERNAME: 'your_bot_username', // for the "big file up to 2 GB" panel
};
```

Host the `frontend/` folder wherever you hosted it before (GitHub Pages
works fine — it's fully static). Make sure that origin is in
`ALLOWED_ORIGINS` in `wrangler.toml`, and redeploy the Worker if you
changed it.

### 6. Test it

1. Upload a small file. First upload asks for your PIN (remembered in the
   browser afterwards). In `auto`/`direct` mode the status line says
   "Direct to Telegram • confirmed x/y parts" — that confirmation comes
   from the webhook, so it also proves step 4b works.
2. Check the channel: you should see `part-0000.bin` messages appear,
   captioned `aidrop:v1:<uploadId>:<index>:<count>`.
3. Open the share link in a private/incognito window — the file should
   download with its original name, byte-for-byte identical.
4. Try a file bigger than 19 MB to see multi-part upload + progress.
5. Use the DELETE button in Active Relays and confirm the channel messages
   disappear and the link stops working.
6. Bot-app mode: send `/myid` to the bot, put that ID in
   `ALLOWED_UPLOADER_IDS`, redeploy, then send the bot a file bigger than
   200 MB. It should reply with a `/s/...` share link and expiry buttons;
   open the link and tap "Get file in Telegram" from another account.

## Direct upload mode (browser → Telegram)

In `direct`/`auto` mode the file bytes never pass through any server you
run — the uploader's own connection carries them:

1. Browser inits the upload with the Worker (PIN checked), then leases
   the bot token + channel id from `POST /api/direct-upload/lease`
   (PIN checked again).
2. Browser splits the file into 19 MB parts and POSTs each one straight
   to `https://api.telegram.org/bot<token>/sendDocument` (6 in parallel),
   with caption `aidrop:v1:<uploadId>:<index>:<count>`.
3. **The CORS catch:** `api.telegram.org` sends no CORS headers, so the
   browser cannot read the `sendDocument` response — no `message_id` /
   `file_id` comes back, and XHR reports an error even on success. The
   request itself still works because `multipart/form-data` with no
   custom headers is a CORS "simple request" (no preflight). So
   confirmation is out-of-band:
4. Telegram delivers a `channel_post` webhook update to the Worker,
   which validates chat id, upload, part index/count and exact part
   size, then records the part in D1. Duplicates (browser retried before
   confirmation landed) keep the first copy; the Worker deletes the
   duplicate message.
5. The browser polls `GET /api/uploads/:id/status` until all parts are
   confirmed, retries unconfirmed parts (bounded rounds), then calls
   complete — which only succeeds when every part is registered.
   In `auto` mode, parts still unconfirmed after retries are uploaded
   through the Worker relay instead.

### Fast MTProto upload (optional, recommended for speed)

Bot API `sendDocument` is slow (~0.27 MB/s measured) compared with the
Telegram app (same file in under a minute). If you set two extra secrets,
the website first tries uploading parts over **MTProto — the app's own
protocol**, logging in as the bot from the browser with parallel chunk
streams (4 parts x 8 workers). Parts, captions, share links and
downloads are unchanged; only the upload pipe is faster.

**Part registration:** a bot does not receive `channel_post` webhook
updates for messages it posts itself, so webhook-only confirmation
stalls at "confirmed 0/N parts" for bot-posted parts (seen live). The
MTProto path therefore registers each part explicitly: the browser sends
the posted message id to `POST /api/uploads/:id/parts/:index/register`
(upload-key auth), the Worker verifies the channel message server-side
(caption + exact size, via `forwardMessage` — `copyMessage` returns only
a message id, nothing to validate), registers the verified copy, and
deletes the browser-posted original so the channel holds one copy per
part. The webhook remains registered for bot-app mode and as a
completeness fallback; it is no longer on the MTProto critical path.
Target is app-like speed (>=1 MB/s on a connection that can do it), but
that is **unproven until tested on your phone/network**.

One-time setup:

1. Go to https://my.telegram.org, log in with your phone number, open
   **API development tools**, create an app (any name/platform).
2. Copy the **api_id** and **api_hash**. The hash is secret and Telegram
   will not let you revoke it — never put it in GitHub, chat, or the
   frontend config.
3. Add both as Cloudflare secrets (Worker → Settings → Variables and
   Secrets, type **Secret**), or:
   `npx wrangler secret put TG_API_ID` and
   `npx wrangler secret put TG_API_HASH`, then redeploy.
4. Open `/api/health` and check `"mtprotoUpload":true`.

How it behaves: the PIN-gated lease then also returns `apiId`/`apiHash`
(and the channel username, needed to resolve the channel entity over
MTProto) to the browser, memory-only, dropped after the upload — exactly
like the bot token, and only to PIN holders. The MTProto library
(teleproto, the maintained GramJS fork, pinned version) is lazy-loaded
from jsDelivr only when an upload starts. If MTProto is not configured,
fails to load/connect, cannot resolve the channel, or any part fails,
the upload automatically falls back to Bot API direct rounds for the
unconfirmed parts, then to the Worker relay in `auto` mode. Status text
shows `Fast upload (MTProto)` vs `Direct to Telegram` so you can see
which pipe ran, with live MB/s either way.

### ⚠️ Security: the token lease

Direct upload has an unavoidable price: **the browser needs the bot
token, so anyone who leases it effectively controls that bot** (post and
delete in any chat where it is admin) until you rotate the token in
BotFather (`/revoke`). Treat the lease like handing out the bot itself:

- `UPLOAD_PIN` is **mandatory** for leases. Without it the lease endpoint
  refuses (403) unless you explicitly set
  `ALLOW_PUBLIC_DIRECT_UPLOAD=true` in `wrangler.toml` — only do that if
  you truly want any visitor to be able to take the bot token.
- Use a **dedicated bot** that is admin **only** in the storage channel,
  never a bot you use for anything else. Worst case, a leaked token can
  spam/delete in that one storage channel and burn its storage — it
  cannot touch your account, chats, or other bots.
- Only give the PIN to uploaders you trust. The frontend keeps the token
  in memory for the duration of one upload only (never `localStorage`),
  but a determined uploader can extract it from their own browser.
- If you suspect a leak: BotFather `/revoke`, then
  `wrangler secret put BOT_TOKEN` with the new token (and re-run
  `setWebhook` from step 4b with the new token in the URL). It is the
  same bot with a new token, so existing `file_id`s and share links
  should keep working.
- Set `WEBHOOK_SECRET` so strangers cannot forge webhook updates to
  register fake parts (the Worker checks the
  `X-Telegram-Bot-Api-Secret-Token` header Telegram sends).

If that trade-off is not acceptable, use `UPLOAD_MODE: 'worker'` — the
token never leaves Cloudflare, no webhook or PIN is strictly required,
and upload bytes ride Cloudflare instead of the visitor (still no
bandwidth bill; the only cost is Worker requests).

### Which mode when?

| | `direct` | `auto` (default) | `worker` |
| --- | --- | --- | --- |
| Upload bytes travel | visitor → Telegram | visitor → Telegram, relay fallback | visitor → Worker → Telegram |
| Bot token in browser | yes (PIN-gated lease) | yes (PIN-gated lease) | never |
| Webhook needed | yes | yes (else falls back) | no |
| If Telegram/webhook hiccups | upload fails after retries | relay finishes the job | n/a |
| Worker requests per upload | init + lease + status polls + complete | same + fallback parts | init + 1 per part + complete |

### Why downloads still go through the Worker

The Worker could redirect downloaders to
`api.telegram.org/file/bot<token>/...` and let Telegram carry download
bytes too — but that URL **contains the bot token**, so every downloader
would receive full control of the bot. Never do that. Instead the Worker
streams parts itself: download bandwidth rides Cloudflare egress (free,
unmetered on the free plan), the token stays secret, expiry/Range/delete
keep working, and downloaders need no Telegram account.

### Alternatives considered

- **GramJS/MTProto session in the browser** (log in as a Telegram user,
  upload up to 2 GB in one file, truly direct): downloaders still cannot
  fetch files from a private channel without being members, so downloads
  would need a relay anyway; plus per-uploader login friction and a
  session string in the browser is full account access. Rejected.
- **Bot deep-link delivery** (`t.me/<bot>?start=<token>`, bot sends the
  file inside Telegram): all bandwidth is Telegram's and resending by
  `file_id` has no size limit, but every downloader needs a Telegram
  account and the delivered copy in their chat survives link expiry.
  Not the main path for drag-drop files — but exactly right for big
  files sent to the bot in the app, so it is implemented as bot-app
  mode below.
- **Public channel + raw `t.me/...` message links**: zero relay, but
  every uploaded file is visible to anyone who finds the channel, and
  the link itself reveals the channel. Instead, the public channel is
  used only server-side: the Worker reads the post embed page and
  **proxies** the download (`/s/<token>/download`), so recipients never
  see the channel link. See "Proxy download" below.

## Bot-app big-file mode (up to 2 GB, no session string)

For files too big for drag-drop, the uploader sends the file **to the bot
inside the Telegram app**. A person can send up to **2 GB** per file
(**4 GB** with Telegram Premium), and although a bot can only *upload*
50 MB / *download* 20 MB through the Bot API, **resending a file it
already received by `file_id` has no size limit** — the bytes never leave
Telegram's servers and never pass through the Worker.

Flow:

1. Authorized uploader sends a document/video/audio/photo/animation/
   voice/video-note to the bot in a private chat.
2. The Worker (via webhook) checks the sender against
   `ALLOWED_UPLOADER_IDS`. Strangers are refused and told their own
   Telegram ID (also available any time via `/myid`) — without this,
   anyone who finds the bot could fill your channel.
3. The bot **copies** the message to the storage channel
   (`copyMessage`, preserving media type), stores metadata + the SHA-256
   hash of a random share token in D1 (`bot_files` table), and replies
   with a share landing link (`<PUBLIC_BASE_URL>/s/<token>`), filename,
   size, expiry, and **inline expiry buttons** (1h / 6h / 24h / 7d;
   default from `BOT_FILE_TTL_SECONDS`, 24h). The reply contains only
   the proxy landing link — never the `t.me/<channel>/<message>` link.
4. The landing page shows filename/size/expiry countdown and buttons:
   **Download** (proxy browser download, no Telegram account — works for
   video/photo/audio posts, see below) and **Get file in Telegram**
   (`t.me/<BOT_USERNAME>?start=<token>` — the bot then sends the file by
   `file_id` in chat, account needed, works for every type). There is
   deliberately **no "open channel post" button**: downloaders must not
   learn the channel username or message id.
5. On expiry the landing page, proxy download and `/start <token>` all
   refuse immediately; the channel copy is deleted within ~5 minutes by
   cron — sooner if anyone visits the expired link (opportunistic
   deletion) — and the original message in the uploader's bot chat is
   best-effort deleted too. The file does not stay in the channel.

Setup extras (on top of the main setup): set `BOT_USERNAME` and
`ALLOWED_UPLOADER_IDS` in `wrangler.toml` (send `/myid` to the bot to
learn your ID, add it, redeploy), set `BOT_USERNAME` in
`frontend/config.js` for the website panel, make sure the webhook
`allowed_updates` includes `message` and `callback_query` (step 4b), and
re-apply `schema.sql` if your D1 predates the `bot_files` table (it is
`CREATE TABLE IF NOT EXISTS`, safe to re-run). `CHANNEL_USERNAME` is
**required for proxy download** and the channel must be **public**; leave
it empty only if you don't want proxy download (private channel).

### Do downloaders need a Telegram login? (honest table)

| Delivery path | Telegram account needed? |
| --- | --- |
| Landing page `/s/<token>` itself | No — anyone with the link can view filename/size/expiry |
| **Download** (proxy, `/s/<token>/download`) | **No** — plain browser download streamed through the Worker. Works for **video/photo/audio/voice** posts; document files get a clear 422 and must use the Telegram button |
| **Get file in Telegram** (bot sends by `file_id`) | **Yes** — downloader must open the bot in Telegram (account + app/web). Works for every file type, including documents |
| Drag-drop mode share link (`/f/...`, ≤400 MB) | No — direct browser download through the Worker, any file type |

So: no-login browser download works for drag-drop files (any type) and
for bot-app **media** files via the proxy. Bot-app **documents** (zip,
pdf, a video sent "as file", …) are delivered inside Telegram.

### Proxy download (public channel, link hidden)

`GET /s/<token>/download` is how bot-app files download in the browser
without a Telegram account — and without revealing the channel:

1. The Worker validates the token (404 unknown, **410 the instant it
   expires**), then fetches the public post embed page
   (`t.me/<channel>/<message_id>?embed=1&mode=tme`) **server-side**.
2. For preview media — **video, round video, voice/audio, photos,
   albums** — that page contains Telegram's direct CDN URL
   (`https://cdn<N>.telesco.pe/file/...?token=...`, short-lived token,
   range-capable). The Worker extracts it (only `telesco.pe` hosts are
   accepted, and the URL never comes from the client) and **streams**
   the bytes through itself, forwarding `Range` for resume/seek and
   setting the stored filename. No redirect: the downloader sees only
   your Worker URL — never the channel username, message id, `t.me`
   link, or CDN URL, in headers or body.
3. **Documents expose no CDN URL** in the embed page (zip/pdf/arbitrary
   files, including a video sent "as file/document" instead of as
   media). Those return **422** with a pointer to "Get file in
   Telegram", which delivers any type inside Telegram. Downloading
   documents without an account would require a logged-in MTProto
   client (third-party downloader sites run their own account pools on
   their servers) — this project deliberately does **not** depend on
   them. Tip: send videos/photos/audio **as media**, not as files, if
   you want proxy download for them.
4. Download bandwidth rides Cloudflare egress (free). A fresh embed page
   is fetched per download request, so the short-lived CDN token never
   goes stale in a stored link. Downloads are counted once per transfer
   (plain GET or range starting at byte 0), not per range chunk.
5. Setup: channel **public**, bot admin with **Post + Delete** rights,
   `CHANNEL_USERNAME` set in `wrangler.toml`. Without it the endpoint
   returns a clear 501 and bot delivery still works.

### Public vs private channel for bot-app files

- **Public (required for proxy download):** a hard-to-guess username is
  **not** privacy. The proxy hides the link from people you share with,
  but anyone who finds/guesses/searches the channel itself can browse
  its whole history — message IDs are sequential — and download every
  stored file (drag-drop parts included, if they share the channel)
  until expiry deletion removes them. Choose this only if that
  visibility window is acceptable; short expiries shrink it.
- **Private:** channel copy is invisible to outsiders; downloaders use
  the bot button (Telegram account needed) and proxy download is off
  (`CHANNEL_USERNAME` empty → 501). Drag-drop mode is unaffected.

### Bot-app expiry limits (read this)

- Expiry stops **new** deliveries/downloads at the expiry instant and
  deletes the **channel copy** within ~5 minutes (cron), or sooner when
  the expired link is visited (opportunistic deletion), plus best-effort
  the original in your bot chat. If Telegram refuses a deletion
  (permissions changed, 48-hour rule — see below), the Worker keeps
  retrying every cron run and logs it rather than silently leaving the
  file in the channel; check Worker logs / delete manually if it
  persists. A copy **already downloaded** or delivered to a downloader's
  Telegram chat **cannot be recalled**.
- The original message also exists in your private chat with the bot
  until cleanup deletes it; deleting messages older than ~48 hours may
  be refused by Telegram (see the deletion note below), in which case
  remove it manually. The share link still dies on time either way.
- Anyone with the landing link can trigger delivery until expiry — treat
  the link like the file. Tokens are 256-bit random, stored hashed.

## How expiry and deletion work

- The expiry clock starts when the upload **completes**.
- The moment a link expires, downloads return **410 Gone** — even before
  cleanup runs.
- A Cloudflare Cron Trigger runs **every 5 minutes**: it deletes expired
  drag-drop part messages and bot-app channel copies (`deleteMessage`)
  so expired files **do not stay in the channel**, and removes/marks the
  D1 rows. Failed channel deletions are retried on the next run and
  logged, never silently dropped. It also cleans up **abandoned
  uploads** (started but never completed) older than 1 hour, including
  their part messages.
- **Opportunistic deletion:** visiting an expired landing/download link
  (or `/start` with an expired token) also triggers deletion in the
  background (`ctx.waitUntil`) while still returning 410 immediately —
  usually faster than waiting for the cron.
- The DELETE button (or `DELETE /api/files/<token>` with the
  `X-Delete-Key` header) removes a file immediately.

> ⚠️ **Deleting old messages — verify on your first 7-day link.** The
> Bot API docs say a message can only be deleted if sent less than
> **48 hours** ago, but also that a bot with the *can_delete_messages*
> admin right in a channel "can delete any message there". Make sure
> the bot has that right (setup step 2). If Telegram still refuses an
> old message, the link expires and stops working either way, the cron
> job drops the metadata so it doesn't retry forever and logs the
> count, and the part messages stay in your storage channel until you
> delete them manually (channel → select messages → delete).
>
> Until you've seen a 7-day expiry delete cleanly, treat ≤ 24h links
> as the guaranteed-deletion option. With a public channel, a leftover
> message is visible to anyone who finds the channel until you delete
> it manually — the Worker retries and logs, but cannot force Telegram.

## Honest limits

- **Max drag-drop file size: 400 MB** (`MAX_FILE_BYTES` in
  `wrangler.toml`). Bot-app mode is separate: up to 2 GB (4 GB Premium)
  per file sent to the bot in Telegram, delivered inside Telegram. Why not bigger? A download costs 2 subrequests per
  part (`getFile` + fetch the bytes) and Cloudflare's free plan allows
  **50 subrequests per request**. 400 MiB = 23 parts = 46 subrequests,
  comfortably inside. You could raise it to ~400 MB (22 parts, 44
  subrequests) but that leaves little headroom; ~450 MB is the hard
  ceiling on the free plan. Uploads don't have this problem (one part per
  request), and Cloudflare's free-plan request body limit is 100 MB,
  well above the 19 MB part size.
- **100,000 Worker requests/day** on Cloudflare's free plan. In direct
  mode an upload costs init + lease + a few status polls + complete
  (parts themselves bypass the Worker); in worker mode add 1 request per
  part. A download = 1 request however big. Fine for personal use, not
  for going viral.
- **No bandwidth charge** on Cloudflare Workers (egress is free) — that's
  the whole point vs. Render's ~5 GB. Direct-mode upload bytes ride the
  visitor's connection to Telegram; downloads stream through the Worker,
  so speed is bounded by Telegram + Cloudflare, typically fast.
- **Telegram flood limits.** Bots posting to a channel can hit rate
  limits (`429 Too Many Requests`) if many parts go up at once. Direct
  mode sends 2 parts in parallel and retries unconfirmed parts in
  bounded rounds; worker mode is sequential with backoff. A single user
  stays well clear; many simultaneous uploaders could still trip it —
  and in direct mode the browser cannot even see a 429 (CORS), it just
  looks like a part that never confirms, hence the retry/fallback path.
- **Abuse / ToS risk if public.** This uses Telegram as file storage,
  which is a grey area. Even with a public channel (needed for proxy
  download), don't advertise it, use a hard-to-guess username and short
  expiries, set an
  **`UPLOAD_PIN`** (mandatory for direct mode — it gates the bot-token
  lease) so strangers can't upload through your bot, and don't advertise
  it as a public file host. If the bot gets banned, the stored parts are
  gone (links are temporary anyway). There is **no built-in rate
  limiting** beyond the PIN — if you ever open uploads to others, add
  Cloudflare rate-limiting rules in the dashboard first.
- **Anyone with the link can download** until it expires. Tokens are
  256-bit random and only their SHA-256 hash is stored, so links can't
  be guessed or recovered from the database — but treat a link like the
  file itself.
- **Part upload buffering (worker mode / auto fallback only):** each
  19 MB relayed part is buffered in Worker memory (limit 128 MB) so the
  multipart request to Telegram has a known Content-Length, which the
  Bot API expects. Direct-mode parts never touch the Worker, and
  downloads are fully streamed, never buffered.
- **Range requests** are supported (single range; multi-range is ignored
  and the full file is served), so download managers and media players
  can resume/seek.

## API reference

| Method & path | Auth | Purpose |
| --- | --- | --- |
| `GET /` | — | Health + limits |
| `POST /api/uploads` | `X-Upload-Pin` (if set) | Init upload. Body: `{filename, size, contentType, ttlSeconds}` → `{uploadId, uploadKey, partSize, partCount}` |
| `POST /api/direct-upload/lease` | `X-Upload-Pin` (required; refused if no PIN set unless `ALLOW_PUBLIC_DIRECT_UPLOAD=true`) | Lease `{botToken, chatId, partSize}` (plus `{apiId, apiHash, channelUsername}` when `TG_API_ID`/`TG_API_HASH` are set) for browser→Telegram direct/MTProto upload. ⚠️ Hands out the bot token — see security section. |
| `PUT /api/uploads/:id/parts/:index` | `X-Upload-Key` | Worker-relay upload of one part, raw bytes, exact part size. Re-uploading the same index replaces the old Telegram message (idempotent retry). |
| `GET /api/uploads/:id/status` (alias `/api/files/:id/status`) | `X-Upload-Key` | `{status, partCount, received[], missing[], complete}` — poll for webhook confirmation of direct parts. |
| `POST /telegram/webhook` | `X-Telegram-Bot-Api-Secret-Token` (if `WEBHOOK_SECRET` set) | Telegram updates: `channel_post` registers direct parts by caption (validates chat/size/index, deletes duplicates); private `message` handles bot-app uploads (authorized IDs only), `/start [token]` delivery by `file_id`, `/myid`; `callback_query` handles expiry buttons. Always 200 for ignored updates. |
| `GET /s/:token` | — | Bot-app share landing page (filename/size/expiry + proxy Download and Telegram delivery buttons; never shows the channel link). 410 after expiry, 404 if unknown. |
| `GET`/`HEAD /s/:token/download` | — | Proxy browser download: Worker fetches the public post embed page, extracts the CDN media URL (video/photo/audio only) and streams it through itself with Range forwarding — downloader never sees the `t.me` link or CDN URL. 422 for documents (use bot delivery), 501 if `CHANNEL_USERNAME` unset, 410 after expiry, 404 if unknown. |
| `POST /api/uploads/:id/complete` | `X-Upload-Key` | Verify all parts registered (either mode), mint share link → `{url, filename, size, expiresAt, deleteKey}` |
| `GET`/`HEAD /f/:token/:filename` | — | Download (Range supported). 410 after expiry, 404 if gone. |
| `DELETE /api/files/:token` | `X-Delete-Key` | Delete file + channel messages immediately. |

`ttlSeconds` must be one of `3600, 21600, 86400, 604800`.

## Tests

```bash
npm test        # node --test, no dependencies to install
npm run check   # node --check on worker + frontend JS
```

The integration tests run the real Worker code against a fake D1 and a
mocked Telegram API: init → out-of-order parts → idempotent retry →
complete → download bytes match → HEAD → cross-part Range (with Telegram
ignoring Range, forcing the Worker to slice) → expiry cleanup deleting
messages, plus PIN gating, validation, delete-key and abandoned-upload
cleanup. Direct mode adds: lease PIN gating (no PIN → refused, wrong PIN
→ refused, correct PIN → lease, explicit public opt-in), webhook secret
verification, webhook part registration with validation failures (wrong
chat / wrong size / unknown upload / unrelated update), duplicate-part
deletion, status polling, and complete-after-direct-parts with a
byte-exact download. Bot-app mode adds: unauthorized uploader rejected
with ID reply, authorized 1.5 GB document copied to channel + token reply
+ expiry buttons, duplicate webhook delivery ignored, landing page with
both delivery buttons and escaped filename, expiry-button authorization,
`/start <token>` delivery by `file_id` with download counting, `/myid`,
expired token refused on `/start` and landing (410), and cron deleting
the channel copy. Proxy download adds: embed media-URL extraction
(video preferred, entity decoding, non-`telesco.pe` hosts rejected),
mocked embed+CDN streaming with byte-exact body, Range forwarding and
download counting, no channel/CDN leakage in headers or body, document
embed → 422, missing `CHANNEL_USERNAME` → 501, and expired-token 410
with opportunistic channel deletion via `ctx.waitUntil`.

Nothing here is deployed by the tests — deployment is steps 1–5 above,
with your own bot token and Cloudflare account.
