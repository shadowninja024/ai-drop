// ai-drop-telegram — Cloudflare Worker backend.
//
// Storage:  a Telegram channel (public if proxy download is enabled;
//           one document message per drag-drop file part).
// Metadata: Cloudflare D1 (file rows + part rows; only SHA-256 hashes of
//           share tokens / keys are stored).
// Bandwidth: downloads stream Telegram -> Worker -> visitor, so the bytes
//           ride Cloudflare egress (no per-GB charge on the free plan),
//           not Render's ~5 GB allowance. Uploads can also go browser ->
//           Telegram directly ("direct mode"): the browser leases the bot
//           token from this Worker (PIN-gated, see README security notes),
//           posts parts straight to api.telegram.org on the visitor's own
//           connection, and this Worker learns about each part from the
//           bot webhook (channel_post), because api.telegram.org sends no
//           CORS headers so the browser cannot read sendDocument replies.
//
// Why parts? The Telegram Bot API lets a bot upload documents up to 50 MB
// but download them (getFile) only up to 20 MB. So the browser splits every
// file into 19,000,000-byte parts — safely under 20 MB however Telegram
// counts it — and this Worker reassembles them in order on download.
//
// Bot-app big-file mode: an authorized user sends ONE file (up to 2 GB,
// 4 GB Premium) to the bot inside Telegram. The bot copies it to the
// storage channel and can resend it by file_id with no size limit, so the
// Worker only stores metadata and mints an expiring share landing page.
// Downloaders either get the file from the bot in Telegram (account
// needed) or, when the storage channel is PUBLIC, use the proxy download
// endpoint: the Worker fetches the public post's embed page server-side,
// extracts Telegram's short-lived CDN media URL (preview media only:
// video/photo/audio/voice — documents expose none), and streams it
// through itself so downloaders never see the t.me channel/message link
// or the CDN URL. The Worker never downloads these bytes via getFile
// (that stops at 20 MB).

export const DEFAULT_PART_SIZE = 19_000_000; // bytes; must stay < 20 MB getFile limit
export const DEFAULT_MAX_FILE_BYTES = 200 * 1024 * 1024; // 200 MiB -> 12 parts
export const TTL_OPTIONS = [3600, 21600, 86400, 604800]; // 1h / 6h / 24h / 7d
const INCOMPLETE_UPLOAD_MAX_AGE_S = 3600; // abandoned uploads cleaned after 1h
const CRON_FILE_LIMIT = 20; // files per cron run…
const CRON_MESSAGE_BUDGET = 40; // …and total deleteMessage calls (subrequest limit is 50)

// ---------------------------------------------------------------------------
// Small pure helpers (exported for unit tests)
// ---------------------------------------------------------------------------

/** Split `size` bytes into part descriptors: [{index, start, end, length}] (end exclusive). */
export function planParts(size, partSize = DEFAULT_PART_SIZE) {
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error('size must be a positive integer');
  if (!Number.isSafeInteger(partSize) || partSize <= 0) throw new Error('partSize must be a positive integer');
  const parts = [];
  for (let start = 0, index = 0; start < size; start += partSize, index++) {
    const end = Math.min(size, start + partSize);
    parts.push({ index, start, end, length: end - start });
  }
  return parts;
}

/**
 * Parse a single HTTP Range header against a file size.
 * Returns {start, end} (end inclusive), 'unsatisfiable', or null to ignore
 * the header (absent, malformed, or multi-range — we serve the full file).
 */
export function parseRange(header, size) {
  if (!header || typeof header !== 'string') return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null; // includes multi-range "bytes=0-1,3-4" -> ignore
  const [, first, last] = m;
  if (first === '' && last === '') return null;
  if (first === '') {
    // Suffix range: last N bytes.
    const n = Number(last);
    if (n <= 0) return 'unsatisfiable';
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(first);
  if (start >= size) return 'unsatisfiable';
  const end = last === '' ? size - 1 : Math.min(Number(last), size - 1);
  if (end < start) return 'unsatisfiable';
  return { start, end };
}

/**
 * Map an inclusive byte range [start, end] onto stored parts.
 * Each entry: {index, skip, take} — skip `skip` bytes into that part,
 * then take `take` bytes from it.
 */
export function rangeToParts(start, end, partSize, partCount) {
  const out = [];
  const firstPart = Math.floor(start / partSize);
  const lastPart = Math.floor(end / partSize);
  for (let index = firstPart; index <= lastPart && index < partCount; index++) {
    const partStart = index * partSize;
    const partEndExclusive = partStart + partSize; // last part may be shorter; take is clamped by range end
    const from = Math.max(start, partStart);
    const to = Math.min(end, partEndExclusive - 1);
    out.push({ index, skip: from - partStart, take: to - from + 1 });
  }
  return out;
}

/** SHA-256 hex digest of a string. Tokens/keys are only ever stored hashed. */
export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Strip path separators / control chars, cap length, never return empty. */
export function sanitizeFilename(name) {
  let base = String(name ?? '').split(/[\\/]/).pop() ?? '';
  base = base.replace(/[\u0000-\u001f\u007f"]/g, '').trim();
  if (base.length > 180) {
    const dot = base.lastIndexOf('.');
    const ext = dot > 0 && base.length - dot <= 12 ? base.slice(dot) : '';
    base = base.slice(0, 180 - ext.length) + ext;
  }
  return base || 'file.bin';
}

/**
 * Caption that ties a Telegram document message to one part of one upload.
 * Both upload paths use it: worker-relay (caption set by this Worker) and
 * direct (caption set by the browser). The webhook parses it to register
 * parts; keep the format stable and machine-readable.
 */
export function directCaption(uploadId, index, partCount) {
  return `aidrop:v1:${uploadId}:${index}:${partCount}`;
}

/** Parse a directCaption(); returns {uploadId, index, partCount} or null. */
export function parseDirectCaption(caption) {
  if (typeof caption !== 'string') return null;
  const m = /^aidrop:v1:([A-Za-z0-9-]{8,64}):(\d{1,6}):(\d{1,6})$/.exec(caption.trim());
  if (!m) return null;
  return { uploadId: m[1], index: Number(m[2]), partCount: Number(m[3]) };
}

/** Escape text for HTML content/attribute contexts (landing page). */
export function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Human-readable byte size for bot replies / landing page. */
export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return 'unknown size';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = n;
  let unit = 'B';
  for (const u of units) {
    if (value < 1024) break;
    value /= 1024;
    unit = u;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${unit}`;
}

// Bot-app media kinds -> Bot API send method + payload field for resending
// by file_id. Resending has no size limit (the file is already on
// Telegram's servers), which is what makes 2 GB bot-app files work.
export const BOT_FILE_SEND = {
  document: { method: 'sendDocument', field: 'document' },
  video: { method: 'sendVideo', field: 'video' },
  audio: { method: 'sendAudio', field: 'audio' },
  photo: { method: 'sendPhoto', field: 'photo' },
  animation: { method: 'sendAnimation', field: 'animation' },
  voice: { method: 'sendVoice', field: 'voice' },
  video_note: { method: 'sendVideoNote', field: 'video_note' },
};

/**
 * Extract a resendable media descriptor from a Telegram message, or null.
 * Order matters: an animation message can also carry a document field, and
 * resending must keep the original type. Photos arrive as a size array —
 * take the largest.
 */
export function extractBotFileMedia(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const pick = (kind, media, fallbackName, fallbackMime) => {
    if (!media?.file_id) return null;
    return {
      kind,
      fileId: media.file_id,
      fileUniqueId: media.file_unique_id || null,
      filename: sanitizeFilename(media.file_name || fallbackName),
      mime: media.mime_type || fallbackMime || null,
      size: Number.isSafeInteger(media.file_size) ? media.file_size : null,
    };
  };
  if (msg.animation) return pick('animation', msg.animation, 'animation.mp4', 'video/mp4');
  if (msg.document) return pick('document', msg.document, 'file.bin', null);
  if (msg.video) return pick('video', msg.video, 'video.mp4', 'video/mp4');
  if (msg.audio) return pick('audio', msg.audio, msg.audio.title ? `${msg.audio.title}.mp3` : 'audio.mp3', 'audio/mpeg');
  if (msg.voice) return pick('voice', msg.voice, 'voice.ogg', 'audio/ogg');
  if (msg.video_note) return pick('video_note', msg.video_note, 'video-note.mp4', 'video/mp4');
  if (Array.isArray(msg.photo) && msg.photo.length) {
    const largest = [...msg.photo].sort((a, b) => (b.file_size || 0) - (a.file_size || 0))[0];
    return pick('photo', largest, 'photo.jpg', 'image/jpeg');
  }
  return null;
}

function decodeHtmlEntities(text) {
  return String(text)
    .replace(/&amp;/gi, '&')
    .replace(/&#0*38;/g, '&')
    .replace(/&#x0*26;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'");
}

/**
 * Extract Telegram's direct CDN media URL from a public post embed page
 * (https://t.me/<channel>/<id>?embed=1&mode=tme), or null.
 *
 * Only preview media exposes one: video / round video / voice / audio /
 * photos / albums, as https://cdn<N>.telesco.pe/file/...?token=... with a
 * short-lived token. Document posts (zip/pdf/arbitrary files) contain no
 * such URL — that is a Telegram limitation, not a parsing miss, and the
 * caller must fall back to bot delivery for those.
 *
 * SSRF guard: only https URLs on cdn<N>.telesco.pe are accepted, and the
 * URL always comes from Telegram's own embed HTML, never from the client.
 * Preference order: video, then audio/voice, then photo.
 */
export function extractEmbedMediaUrl(html, kind = null) {
  if (typeof html !== 'string' || !html) return null;
  const telesco = String.raw`https://cdn\d+\.telesco\.pe/file/[^"'\s<>]+`;
  const video = [
    new RegExp(String.raw`<video[^>]+src=["'](${telesco})["']`, 'i'),
    new RegExp(String.raw`<video[^>]*>\s*<source[^>]+src=["'](${telesco})["']`, 'i'),
    new RegExp(String.raw`<meta[^>]+property=["']og:video(?::url)?["'][^>]+content=["'](${telesco})["']`, 'i'),
    new RegExp(String.raw`<meta[^>]+content=["'](${telesco})["'][^>]+property=["']og:video(?::url)?["']`, 'i'),
  ];
  const audio = [
    new RegExp(String.raw`<audio[^>]+src=["'](${telesco})["']`, 'i'),
    new RegExp(String.raw`<meta[^>]+property=["']og:audio(?::url)?["'][^>]+content=["'](${telesco})["']`, 'i'),
    new RegExp(String.raw`<meta[^>]+content=["'](${telesco})["'][^>]+property=["']og:audio(?::url)?["']`, 'i'),
  ];
  const photo = [
    new RegExp(String.raw`tgme_widget_message_photo_wrap[^>]*style=["'][^"']*url\(["']?(${telesco})["']?\)`, 'i'),
    new RegExp(String.raw`url\(["']?(${telesco})["']?\)`, 'i'),
    new RegExp(String.raw`<img[^>]+src=["'](${telesco})["']`, 'i'),
    new RegExp(String.raw`<meta[^>]+property=["']og:image["'][^>]+content=["'](${telesco})["']`, 'i'),
  ];
  // Kind-aware: a video post whose embed only exposes its thumbnail must
  // NOT fall back to the photo patterns (that downloads a .jpg instead of
  // the video). Large videos may have no web-preview stream at all.
  let patterns;
  if (kind === 'video' || kind === 'video_note' || kind === 'animation') patterns = video;
  else if (kind === 'audio' || kind === 'voice') patterns = audio;
  else if (kind === 'photo') patterns = photo;
  else if (kind) return null; // document/sticker/etc: no preview URL
  else patterns = [...video, ...audio, ...photo, new RegExp(`(${telesco})`, 'i')];
  for (const pattern of patterns) {
    const m = pattern.exec(html);
    if (!m) continue;
    const candidate = decodeHtmlEntities(m[1]).replace(/[),.;]+$/, '');
    try {
      const url = new URL(candidate);
      if (url.protocol === 'https:' && /^cdn\d+\.telesco\.pe$/.test(url.hostname)) {
        return url.toString();
      }
    } catch { /* keep looking */ }
  }
  return null;
}

/** RFC 5987 Content-Disposition that cannot break out of the header. */
export function contentDisposition(filename) {
  const safe = sanitizeFilename(filename);
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`;
}

// ---------------------------------------------------------------------------
// Config / misc
// ---------------------------------------------------------------------------

function config(env) {
  const partSize = Math.min(
    Math.max(1, parseInt(env.PART_SIZE_BYTES, 10) || DEFAULT_PART_SIZE),
    DEFAULT_PART_SIZE, // never allow a part the bot could not download back
  );
  const maxFileBytes = Math.max(1, parseInt(env.MAX_FILE_BYTES, 10) || DEFAULT_MAX_FILE_BYTES);
  const username = (value) => {
    const name = String(value || '').replace(/^@/, '').trim();
    return /^[A-Za-z0-9_]{5,32}$/.test(name) ? name : '';
  };
  const botFileTtlRaw = parseInt(env.BOT_FILE_TTL_SECONDS, 10);
  return {
    partSize,
    maxFileBytes,
    // Direct-upload leases hand the bot token to a browser. Only allow that
    // without a PIN if the operator explicitly opted in (see README).
    allowPublicDirectUpload: String(env.ALLOW_PUBLIC_DIRECT_UPLOAD || '').toLowerCase() === 'true',
    // Bot-app big-file mode.
    botUsername: username(env.BOT_USERNAME),
    channelUsername: username(env.CHANNEL_USERNAME),
    allowedUploaderIds: new Set(
      String(env.ALLOWED_UPLOADER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean),
    ),
    publicBaseUrl: String(env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
    botFileTtlSeconds:
      Number.isSafeInteger(botFileTtlRaw) && botFileTtlRaw >= 60 && botFileTtlRaw <= 604800
        ? botFileTtlRaw
        : 86400,
  };
}

function randomToken(bytes = 32) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return btoa(String.fromCharCode(...buf)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Constant-time-ish comparison for equal-length hex digests.
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function keyMatches(presentedKey, storedHash) {
  if (!presentedKey || !storedHash) return false;
  return safeEqual(await sha256Hex(presentedKey), storedHash);
}

/** True if the request carries the configured UPLOAD_PIN (or none is set). */
async function pinMatches(request, env) {
  if (!env.UPLOAD_PIN) return true;
  const pin = request.headers.get('X-Upload-Pin') || '';
  return safeEqual(await sha256Hex(pin), await sha256Hex(String(env.UPLOAD_PIN)));
}

function corsHeaders(request, env) {
  const allowed = String(env.ALLOWED_ORIGINS || '*').split(',').map((s) => s.trim()).filter(Boolean);
  const origin = request.headers.get('Origin') || '';
  const allowOrigin = allowed.includes('*') ? '*' : allowed.includes(origin) ? origin : allowed[0] || '*';
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Upload-Key, X-Delete-Key, X-Upload-Pin',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function json(request, env, status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders(request, env) },
  });
}

const nowS = () => Math.floor(Date.now() / 1000);

// Types that could execute in a browser if a download were ever rendered
// inline. Downloads are always `attachment` + nosniff, but belt and braces.
const FORCE_OCTET_STREAM = new Set(['text/html', 'application/xhtml+xml', 'image/svg+xml', 'text/javascript', 'application/javascript']);
function safeContentType(type) {
  const t = String(type || '').toLowerCase().split(';')[0].trim();
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(t) || FORCE_OCTET_STREAM.has(t)) {
    return 'application/octet-stream';
  }
  return t;
}

// ---------------------------------------------------------------------------
// Telegram Bot API
// ---------------------------------------------------------------------------

async function telegram(env, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => null);
  if (!data?.ok) {
    const err = new Error(`Telegram ${method} failed: ${data?.description || `HTTP ${res.status}`}`);
    err.telegramDescription = data?.description || '';
    err.telegramStatus = res.status;
    throw err;
  }
  return data.result;
}

/**
 * Upload one part as a document message in the storage channel.
 * The part (<= 19 MB) is buffered so the multipart body has a known
 * Content-Length, which Telegram's Bot API expects; 19 MB is well inside
 * the Worker's 128 MB memory limit, and parts arrive one request at a time.
 */
async function telegramSendPart(env, uploadId, index, partCount, bytes) {
  const form = new FormData();
  form.append('chat_id', String(env.CHAT_ID));
  form.append('disable_notification', 'true');
  // Same caption format as direct uploads, so the webhook (if configured)
  // recognises this message too and treats it as the same part, not a dupe.
  form.append('caption', directCaption(uploadId, index, partCount));
  form.append(
    'document',
    new Blob([bytes], { type: 'application/octet-stream' }),
    `part-${String(index).padStart(4, '0')}.bin`,
  );
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, {
    method: 'POST',
    body: form,
  });
  const data = await res.json().catch(() => null);
  if (!data?.ok) {
    throw new Error(`Telegram sendDocument failed: ${data?.description || `HTTP ${res.status}`}`);
  }
  const msg = data.result;
  if (!msg?.message_id || !msg?.document?.file_id) throw new Error('Telegram sendDocument returned no document');
  return { messageId: msg.message_id, fileId: msg.document.file_id };
}

/** Best-effort delete; returns 'deleted' | 'gone' | 'undeletable' | 'failed'. */
async function telegramDeleteMessage(env, messageId) {
  return telegramDeleteMessageInChat(env, env.CHAT_ID, messageId);
}

async function telegramDeleteMessageInChat(env, chatId, messageId) {
  try {
    await telegram(env, 'deleteMessage', { chat_id: chatId, message_id: messageId });
    return 'deleted';
  } catch (err) {
    const d = (err.telegramDescription || err.message || '').toLowerCase();
    if (d.includes('message to delete not found') || d.includes('message_id_invalid')) return 'gone';
    // Telegram may refuse to delete older messages (48-hour rule) despite
    // the bot's can_delete_messages channel right. The share link still
    // expires; such part messages then need manual cleanup (see README).
    if (d.includes("can't be deleted") || d.includes('cant be deleted')) return 'undeletable';
    return 'failed';
  }
}

/** Delete every part message of a file row, then its D1 rows. */
async function destroyFile(env, file) {
  const { results: parts } = await env.DB
    .prepare('SELECT * FROM parts WHERE file_id = ? ORDER BY idx ASC')
    .bind(file.id)
    .all();
  let undeletable = 0;
  let failed = 0;
  for (const part of parts) {
    const outcome = await telegramDeleteMessage(env, part.message_id);
    if (outcome === 'undeletable') undeletable++;
    if (outcome === 'failed') failed++;
  }
  // Transient failures (network / flood-wait / lost admin rights): keep the
  // rows so the next cron run retries. The link is already dead either way.
  if (failed > 0) return { deleted: false, undeletable, failed };
  await env.DB.prepare('DELETE FROM parts WHERE file_id = ?').bind(file.id).run();
  await env.DB.prepare('DELETE FROM files WHERE id = ?').bind(file.id).run();
  return { deleted: true, undeletable, failed: 0 };
}

/**
 * Delete an expired bot-app file's channel copy (the file must not stay
 * in the channel after expiry) plus, best effort, the original message in
 * the uploader's bot chat. Only marks the row 'expired' once the channel
 * message is confirmed gone; on 'failed'/'undeletable' the row stays
 * 'ready' (the link already refuses via expires_at) so the next cron run
 * or expired-link visit retries, and the failure is logged — never
 * silently dropped. The row is kept after success so landing pages
 * answer 410 instead of 404.
 * Returns { removed, channelOutcome }.
 */
async function deleteBotFileRow(env, row) {
  let channelOutcome = 'gone';
  if (row.channel_message_id) {
    channelOutcome = await telegramDeleteMessage(env, row.channel_message_id);
  }
  if (row.source_chat_id && row.source_message_id) {
    await telegramDeleteMessageInChat(env, row.source_chat_id, row.source_message_id); // best effort
  }
  if (channelOutcome === 'failed' || channelOutcome === 'undeletable') {
    console.error(
      `ai-drop: channel deletion for expired bot file ${row.id} outcome=${channelOutcome}; will retry`,
    );
    return { removed: false, channelOutcome };
  }
  await env.DB.prepare("UPDATE bot_files SET status = 'expired' WHERE id = ?").bind(row.id).run();
  return { removed: true, channelOutcome };
}

/**
 * Fire-and-forget expiry deletion for an expired-but-not-yet-cleaned file
 * hit by a landing/download/start request. The 410 response goes out
 * immediately; deletion runs in ctx.waitUntil. Without a ctx (tests that
 * don't provide one) nothing is scheduled — cron still handles it.
 */
function scheduleBotFileDeletion(ctx, env, row) {
  if (!ctx?.waitUntil || !row || row.status !== 'ready' || row.expires_at > nowS()) return;
  ctx.waitUntil(
    deleteBotFileRow(env, row).catch((err) =>
      console.error(`ai-drop: opportunistic deletion for bot file ${row.id} failed:`, err.message),
    ),
  );
}

/** Same opportunistic cleanup for an expired drag-drop file (parts). */
function scheduleFileDeletion(ctx, env, file) {
  if (!ctx?.waitUntil || !file || file.status !== 'ready' || !file.expires_at || file.expires_at > nowS()) return;
  ctx.waitUntil(
    destroyFile(env, file).catch((err) =>
      console.error(`ai-drop: opportunistic deletion for file ${file.id} failed:`, err.message),
    ),
  );
}

// ---------------------------------------------------------------------------
// API handlers
// ---------------------------------------------------------------------------

async function initUpload(request, env) {
  // Optional shared PIN so strangers cannot use your bot/channel as storage.
  if (!(await pinMatches(request, env))) {
    return json(request, env, 401, { error: 'pin_required', detail: 'A valid upload PIN is required.' });
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return json(request, env, 400, { error: 'bad_json' });
  }
  const { partSize, maxFileBytes } = config(env);
  const size = body?.size;
  const ttlSeconds = body?.ttlSeconds;
  if (!Number.isSafeInteger(size) || size <= 0) {
    return json(request, env, 400, { error: 'bad_size', detail: 'size must be a positive integer number of bytes.' });
  }
  if (size > maxFileBytes) {
    return json(request, env, 413, { error: 'too_large', detail: `File exceeds the ${maxFileBytes}-byte limit.`, maxFileBytes });
  }
  if (!TTL_OPTIONS.includes(ttlSeconds)) {
    return json(request, env, 400, { error: 'bad_ttl', detail: `ttlSeconds must be one of ${TTL_OPTIONS.join(', ')}.` });
  }
  const filename = sanitizeFilename(body?.filename);
  const contentType = safeContentType(body?.contentType);
  const parts = planParts(size, partSize);
  const uploadId = crypto.randomUUID();
  const uploadKey = randomToken();
  const createdAt = nowS();
  await env.DB
    .prepare(
      `INSERT INTO files (id, token_hash, upload_key_hash, delete_key_hash, filename, content_type,
                          size, part_size, part_count, ttl_seconds, status, created_at, expires_at, completed_at)
       VALUES (?, NULL, ?, NULL, ?, ?, ?, ?, ?, ?, 'uploading', ?, NULL, NULL)`,
    )
    .bind(uploadId, await sha256Hex(uploadKey), filename, contentType, size, partSize, parts.length, ttlSeconds, createdAt)
    .run();
  return json(request, env, 201, {
    uploadId,
    uploadKey,
    partSize,
    partCount: parts.length,
    maxFileBytes,
  });
}

async function loadUploadForKey(request, env, uploadId) {
  const file = await env.DB.prepare('SELECT * FROM files WHERE id = ?').bind(uploadId).first();
  if (!file) return { error: json(request, env, 404, { error: 'upload_not_found' }) };
  if (!(await keyMatches(request.headers.get('X-Upload-Key'), file.upload_key_hash))) {
    return { error: json(request, env, 403, { error: 'bad_upload_key' }) };
  }
  return { file };
}

/**
 * Direct-upload token lease.
 *
 * ⚠️ This returns the BOT TOKEN to the browser. That is the unavoidable
 * price of browser -> Telegram direct upload: the browser needs the token
 * to call sendDocument itself. Anyone holding it controls the bot (post /
 * delete in chats where it is admin) until it is rotated in BotFather.
 * Therefore: a correct UPLOAD_PIN is mandatory, and if no PIN is configured
 * leases are refused unless ALLOW_PUBLIC_DIRECT_UPLOAD=true was set
 * explicitly. Use a dedicated bot that is admin ONLY in the storage
 * channel, and only lease to uploaders you trust. See README.
 */
async function directUploadLease(request, env) {
  const { partSize, allowPublicDirectUpload } = config(env);
  if (!env.UPLOAD_PIN && !allowPublicDirectUpload) {
    return json(request, env, 403, {
      error: 'direct_upload_disabled',
      detail:
        'Direct upload is disabled: set the UPLOAD_PIN secret (required, it gates the bot-token lease) ' +
        'or set ALLOW_PUBLIC_DIRECT_UPLOAD=true if you really want anyone to lease the bot token. ' +
        'Worker-relay upload still works.',
    });
  }
  if (!(await pinMatches(request, env))) {
    return json(request, env, 401, { error: 'pin_required', detail: 'A valid upload PIN is required for direct upload.' });
  }
  const body = {
    botToken: env.BOT_TOKEN,
    chatId: String(env.CHAT_ID),
    partSize,
    // The browser cannot read sendDocument responses (no CORS headers on
    // api.telegram.org); parts are confirmed via webhook + status polling.
    confirmVia: 'webhook',
  };
  // Fast MTProto upload (browser logs in as the bot, app-like protocol):
  // only when the operator configured TG_API_ID/TG_API_HASH secrets.
  // These values are leased under exactly the same PIN gate as the bot
  // token, held in browser memory only, and never exposed elsewhere.
  // channelUsername lets the browser resolve the public channel entity
  // (a bare -100 id usually lacks the access hash MTProto needs); it is
  // only ever sent here, to a PIN holder — never in health/landing/config.
  const apiId = Number.parseInt(String(env.TG_API_ID || ''), 10);
  if (Number.isFinite(apiId) && apiId > 0 && env.TG_API_HASH) {
    body.apiId = apiId;
    body.apiHash = String(env.TG_API_HASH);
    const channelUsername = config(env).channelUsername;
    if (channelUsername) body.channelUsername = channelUsername;
  }
  return json(request, env, 200, body);
}

/** Which parts of an in-progress upload have been registered so far. */
async function uploadStatus(request, env, uploadId) {
  const { file, error } = await loadUploadForKey(request, env, uploadId);
  if (error) return error;
  const { results: parts } = await env.DB
    .prepare('SELECT idx, size FROM parts WHERE file_id = ? ORDER BY idx ASC')
    .bind(file.id)
    .all();
  const received = parts.map((p) => p.idx);
  const have = new Set(received);
  const missing = [];
  for (let i = 0; i < file.part_count; i++) if (!have.has(i)) missing.push(i);
  return json(request, env, 200, {
    uploadId: file.id,
    status: file.status,
    partCount: file.part_count,
    received,
    missing,
    complete: missing.length === 0,
  });
}

// ---------------------------------------------------------------------------
// Bot-app big-file mode (send up to 2 GB to the bot inside Telegram)
// ---------------------------------------------------------------------------

/** Best-effort bot message; never throws (webhook must still answer 200). */
async function botReply(env, chatId, text, extra = {}) {
  try {
    return await telegram(env, 'sendMessage', {
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
      ...extra,
    });
  } catch (err) {
    console.error('ai-drop bot reply failed:', err.message);
    return null;
  }
}

function botFileExpiryKeyboard(id) {
  return {
    inline_keyboard: [
      TTL_OPTIONS.map((ttl) => ({
        text: ttl === 3600 ? '1h' : ttl === 21600 ? '6h' : ttl === 86400 ? '24h' : '7d',
        callback_data: `exp:${id}:${ttl}`,
      })),
    ],
  };
}

function botFileLandingUrl(request, env, token) {
  const { publicBaseUrl } = config(env);
  const base = publicBaseUrl || new URL(request.url).origin;
  return `${base}/s/${token}`;
}

// NOTE: there is deliberately no helper that builds the public
// t.me/<channel>/<message> URL for display. The storage channel may be
// public (the proxy download needs that), but share recipients must never
// learn the channel username or message id — the embed URL is built
// server-side inside the proxy handler and never leaves the Worker.

/**
 * Authorized user sent a file to the bot in a private chat. Copy it to the
 * storage channel (copyMessage preserves the media type; the file itself
 * never passes through this Worker), store metadata + hashed token, and
 * reply with the share landing link + expiry buttons.
 */
async function handleBotFileUpload(request, env, msg, media) {
  const cfg = config(env);
  const senderId = msg.from?.id;
  const chatId = msg.chat.id;
  if (!senderId || !cfg.allowedUploaderIds.has(String(senderId))) {
    await botReply(
      env,
      chatId,
      '⛔ You are not an authorized uploader for this bot, so the file was not stored.\n' +
        `Your Telegram ID is ${senderId ?? 'unknown'}.\n` +
        'If this is your bot, add that ID to ALLOWED_UPLOADER_IDS in wrangler.toml and redeploy.',
    );
    return json(request, env, 200, { ok: true, ignored: 'unauthorized_uploader' });
  }

  // Webhook-retry idempotency: same source message must not copy twice.
  const existing = await env.DB
    .prepare('SELECT * FROM bot_files WHERE source_chat_id = ? AND source_message_id = ?')
    .bind(chatId, msg.message_id)
    .first();
  if (existing) {
    return json(request, env, 200, { ok: true, ignored: 'duplicate_bot_file', id: existing.id });
  }

  let copied;
  try {
    copied = await telegram(env, 'copyMessage', {
      chat_id: env.CHAT_ID,
      from_chat_id: chatId,
      message_id: msg.message_id,
      disable_notification: true,
    });
  } catch (err) {
    await botReply(env, chatId, `❌ Could not store that file in the channel: ${err.message}`);
    return json(request, env, 200, { ok: true, ignored: 'copy_failed' });
  }

  const id = randomToken(12);
  const token = randomToken();
  const createdAt = nowS();
  const expiresAt = createdAt + cfg.botFileTtlSeconds;
  const row = {
    id,
    token_hash: await sha256Hex(token),
    file_id: media.fileId,
    file_unique_id: media.fileUniqueId,
    kind: media.kind,
    filename: media.filename,
    mime: media.mime,
    size: media.size,
    channel_message_id: copied?.message_id ?? null,
    source_chat_id: chatId,
    source_message_id: msg.message_id,
    uploader_id: senderId,
    expires_at: expiresAt,
    created_at: createdAt,
    downloads: 0,
    status: 'ready',
  };
  try {
    await env.DB
      .prepare(
        `INSERT INTO bot_files (id, token_hash, file_id, file_unique_id, kind, filename, mime, size,
                                channel_message_id, source_chat_id, source_message_id, uploader_id,
                                expires_at, created_at, downloads, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'ready')`,
      )
      .bind(
        row.id, row.token_hash, row.file_id, row.file_unique_id, row.kind, row.filename, row.mime,
        row.size, row.channel_message_id, row.source_chat_id, row.source_message_id, row.uploader_id,
        row.expires_at, row.created_at,
      )
      .run();
  } catch {
    // Lost a race / duplicate source message: remove the extra channel copy.
    if (row.channel_message_id) await telegramDeleteMessage(env, row.channel_message_id);
    return json(request, env, 200, { ok: true, ignored: 'duplicate_bot_file' });
  }

  const landingUrl = botFileLandingUrl(request, env, token);
  const lines = [
    '✅ Stored. Share this link:',
    landingUrl,
    '',
    `📄 ${row.filename} (${formatBytes(row.size)})`,
    `Expires: ${new Date(expiresAt * 1000).toISOString()} (tap a button to change)`,
    // Never include the t.me channel/message link, even to the uploader:
    // downloaders must only ever see the proxy landing link.
    'Downloaders use the link above — browser download for video/photo/audio, ' +
      'or "Get file in Telegram" for any file type (account needed).',
  ];
  await botReply(env, chatId, lines.join('\n'), { reply_markup: botFileExpiryKeyboard(id) });
  return json(request, env, 200, { ok: true, botFile: true, id });
}

/** /start [token] in a private chat: instructions, or deliver by file_id. */
async function handleBotStart(request, env, msg, tokenArg, ctx) {
  const chatId = msg.chat.id;
  if (!tokenArg) {
    await botReply(
      env,
      chatId,
      '👋 Send me a file (up to 2 GB, 4 GB with Telegram Premium) and I will store it and reply with an expiring share link.\n' +
        'Only authorized uploaders can store files. Send /myid to see your Telegram ID.',
    );
    return json(request, env, 200, { ok: true, start: 'instructions' });
  }
  const row = await env.DB
    .prepare('SELECT * FROM bot_files WHERE token_hash = ?')
    .bind(await sha256Hex(tokenArg))
    .first();
  if (!row || row.status !== 'ready' || row.expires_at <= nowS()) {
    scheduleBotFileDeletion(ctx, env, row); // expired but not yet cleaned: delete channel copy now
    await botReply(env, chatId, '⌛ This link is invalid or has expired. Ask the sender for a new one.');
    return json(request, env, 200, { ok: true, delivered: false, reason: 'expired_or_missing' });
  }
  const send = BOT_FILE_SEND[row.kind] || BOT_FILE_SEND.document;
  const payload = { chat_id: chatId, [send.field]: row.file_id };
  if (row.kind !== 'video_note') payload.caption = row.filename;
  try {
    await telegram(env, send.method, payload);
  } catch (err) {
    await botReply(env, chatId, `❌ Could not deliver that file: ${err.message}`);
    return json(request, env, 200, { ok: true, delivered: false, reason: 'send_failed' });
  }
  await env.DB.prepare('UPDATE bot_files SET downloads = downloads + 1 WHERE id = ?').bind(row.id).run();
  return json(request, env, 200, { ok: true, delivered: true, id: row.id });
}

/** Inline expiry buttons on the upload confirmation message. */
async function handleBotCallback(request, env, callback) {
  const answer = async (text, showAlert = false) => {
    try {
      await telegram(env, 'answerCallbackQuery', {
        callback_query_id: callback.id,
        text,
        show_alert: showAlert,
      });
    } catch { /* best effort */ }
  };
  const m = /^exp:([A-Za-z0-9_-]{8,32}):(\d+)$/.exec(String(callback.data || ''));
  if (!m || !TTL_OPTIONS.includes(Number(m[2]))) {
    await answer('Unknown action.', true);
    return json(request, env, 200, { ok: true, ignored: 'unknown_callback' });
  }
  const [, id, ttlRaw] = m;
  const row = await env.DB.prepare('SELECT * FROM bot_files WHERE id = ?').bind(id).first();
  if (!row || row.status !== 'ready' || row.expires_at <= nowS()) {
    await answer('This file has already expired.', true);
    return json(request, env, 200, { ok: true, ignored: 'expired_or_missing' });
  }
  const senderId = callback.from?.id;
  if (String(senderId) !== String(row.uploader_id) && !config(env).allowedUploaderIds.has(String(senderId))) {
    await answer('Only the uploader can change expiry.', true);
    return json(request, env, 200, { ok: true, ignored: 'not_uploader' });
  }
  const expiresAt = nowS() + Number(ttlRaw);
  await env.DB.prepare('UPDATE bot_files SET expires_at = ? WHERE id = ?').bind(expiresAt, id).run();
  await answer(`Expiry set: ${new Date(expiresAt * 1000).toISOString()}`);
  // Refresh the confirmation message text (the share link in it cannot be
  // re-minted — only its hash is stored — so edit around it).
  const cbMsg = callback.message;
  if (cbMsg?.chat?.id && cbMsg?.message_id && typeof cbMsg.text === 'string') {
    const text = /^Expires:.*$/m.test(cbMsg.text)
      ? cbMsg.text.replace(/^Expires:.*$/m, `Expires: ${new Date(expiresAt * 1000).toISOString()} (tap a button to change)`)
      : `${cbMsg.text}\nExpires: ${new Date(expiresAt * 1000).toISOString()}`;
    try {
      await telegram(env, 'editMessageText', {
        chat_id: cbMsg.chat.id,
        message_id: cbMsg.message_id,
        text,
        disable_web_page_preview: true,
        reply_markup: botFileExpiryKeyboard(id),
      });
    } catch { /* message may be too old to edit; expiry is set regardless */ }
  }
  return json(request, env, 200, { ok: true, expiryUpdated: true, id, expiresAt });
}

/** Private-chat webhook messages: /myid, /start [token], media uploads. */
async function handleBotPrivateMessage(request, env, msg, ctx) {
  const text = typeof msg.text === 'string' ? msg.text.trim() : '';
  const command = /^\/([a-z]+)(?:@[A-Za-z0-9_]+)?(?:\s+(\S+))?/i.exec(text);
  if (command && command[1].toLowerCase() === 'myid') {
    await botReply(env, msg.chat.id, `Your Telegram ID is ${msg.from?.id ?? 'unknown'}.`);
    return json(request, env, 200, { ok: true, command: 'myid' });
  }
  if (command && command[1].toLowerCase() === 'start') {
    return handleBotStart(request, env, msg, command[2] || '', ctx);
  }
  const media = extractBotFileMedia(msg);
  if (media) return handleBotFileUpload(request, env, msg, media);
  return json(request, env, 200, { ok: true, ignored: 'private_message' });
}

function landingHtml({ title, body, status = 200 }) {
  return new Response(
    `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(title)} // NEXUS DROP</title>
<style>
  body{background:#050816;color:#e5f6ff;font-family:'JetBrains Mono',ui-monospace,monospace;
       margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:1rem;box-sizing:border-box}
  .card{max-width:520px;width:100%;background:rgba(255,255,255,.04);border:1px solid rgba(0,240,255,.25);
        border-radius:16px;padding:1.5rem;box-sizing:border-box}
  h1{font-size:1.1rem;letter-spacing:.06em;margin:.2rem 0 1rem;word-break:break-all}
  .badge{color:#00f0ff;font-size:.72rem;letter-spacing:.12em}
  .meta{color:#93a7c4;font-size:.85rem;line-height:1.7}
  a.btn{display:block;text-align:center;text-decoration:none;font-weight:700;letter-spacing:.04em;
        padding:.85rem 1rem;border-radius:10px;margin-top:1rem;box-sizing:border-box}
  a.primary{background:linear-gradient(135deg,#00f0ff,#0ea5e9);color:#030712}
  a.secondary{border:1px solid #00f0ff;color:#00f0ff}
  .note{color:#93a7c4;font-size:.75rem;margin-top:.45rem;text-align:center}
  .disabled{opacity:.45}
</style></head><body><main class="card">${body}</main></body></html>`,
    {
      status,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy':
          "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
      },
    },
  );
}

/**
 * Share landing page for bot-app files: GET /s/:token.
 * Buttons: proxy "Download" (browser, no Telegram account — works for
 * video/photo/audio posts via the public-channel embed CDN, see
 * botFileProxyDownload) and "Get file in Telegram" (bot delivery by
 * file_id, account needed, works for every type including documents).
 * The t.me channel/message link is NEVER shown here.
 */
async function botFileLanding(request, env, token, ctx) {
  const row = await env.DB
    .prepare('SELECT * FROM bot_files WHERE token_hash = ?')
    .bind(await sha256Hex(token))
    .first();
  if (!row) {
    return landingHtml({
      title: 'Link not found',
      status: 404,
      body: '<div class="badge">NEXUS DROP</div><h1>Link not found</h1><p class="meta">This share link does not exist. Ask the sender for a new one.</p>',
    });
  }
  if (row.status !== 'ready' || row.expires_at <= nowS()) {
    scheduleBotFileDeletion(ctx, env, row); // delete channel copy now, don't wait for cron
    return landingHtml({
      title: 'Link expired',
      status: 410,
      body: `<div class="badge">NEXUS DROP</div><h1>Link expired</h1><p class="meta">${escapeHtml(row.filename)} is no longer available. Ask the sender to share it again.</p>`,
    });
  }
  const cfg = config(env);
  const expiresIso = new Date(row.expires_at * 1000).toISOString();
  const downloadButton = `<a class="btn primary" href="/s/${encodeURIComponent(token)}/download">DOWNLOAD</a>
       <p class="note">Browser download, no Telegram account — works for video, photo and audio files. For document files (zip, pdf, …) use the Telegram button below.</p>`;
  const botButton = cfg.botUsername
    ? `<a class="btn secondary" href="https://t.me/${cfg.botUsername}?start=${encodeURIComponent(token)}">GET FILE IN TELEGRAM</a>
       <p class="note">Needs a Telegram account — the bot sends you the file in chat. Works for every file type.</p>`
    : `<a class="btn secondary disabled" aria-disabled="true">GET FILE IN TELEGRAM</a>
       <p class="note">Bot delivery is not configured (BOT_USERNAME unset).</p>`;
  return landingHtml({
    title: row.filename,
    body: `<div class="badge">NEXUS DROP // SHARED FILE</div>
<h1>${escapeHtml(row.filename)}</h1>
<p class="meta">Size: ${escapeHtml(formatBytes(row.size))}<br>
Expires: ${escapeHtml(expiresIso)} (<span id="countdown">…</span>)</p>
${downloadButton}
${botButton}
<script>
  var end = ${row.expires_at * 1000};
  function tick() {
    var s = Math.max(0, Math.floor((end - Date.now()) / 1000));
    var d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600),
        m = Math.floor((s % 3600) / 60), sec = s % 60;
    document.getElementById('countdown').textContent =
      s === 0 ? 'expired' : (d > 0 ? d + 'd ' : '') + h + 'h ' + m + 'm ' + sec + 's left';
  }
  tick(); setInterval(tick, 1000);
</script>`,
  });
}

const EMBED_USER_AGENT =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36';

/**
 * Proxy download for bot-app files: GET|HEAD /s/:token/download.
 *
 * The storage channel is public, so its post embed page
 * (t.me/<channel>/<id>?embed=1&mode=tme) contains a short-lived direct
 * CDN URL for preview media (video/photo/audio/voice). This handler
 * fetches that page server-side, extracts the CDN URL (telesco.pe hosts
 * only), and STREAMS the bytes through the Worker — no redirect — so the
 * downloader never sees the channel username, message id, t.me link, or
 * CDN URL. Download bandwidth rides Cloudflare egress; no Telegram
 * account is needed.
 *
 * Documents (zip/pdf/arbitrary files, including videos sent "as file")
 * expose no CDN URL in the embed HTML, so they get a 422 pointing back to
 * the landing page's "Get file in Telegram" bot delivery, which works
 * for every type. Third-party downloader APIs are deliberately not used.
 */
async function botFileProxyDownload(request, env, token, ctx) {
  const errorPage = (status, title, message) =>
    landingHtml({
      title,
      status,
      body: `<div class="badge">NEXUS DROP</div><h1>${escapeHtml(title)}</h1><p class="meta">${message}</p>
<p class="note"><a href="/s/${encodeURIComponent(token)}" style="color:#00f0ff">Back to the share page</a></p>`,
    });

  const row = await env.DB
    .prepare('SELECT * FROM bot_files WHERE token_hash = ?')
    .bind(await sha256Hex(token))
    .first();
  if (!row) {
    return errorPage(404, 'Link not found', 'This share link does not exist. Ask the sender for a new one.');
  }
  if (row.status !== 'ready' || row.expires_at <= nowS()) {
    scheduleBotFileDeletion(ctx, env, row); // delete channel copy now, don't wait for cron
    return errorPage(410, 'Link expired', 'This file is no longer available. Ask the sender to share it again.');
  }

  const { channelUsername } = config(env);
  if (!channelUsername || !row.channel_message_id) {
    // Proxy needs the public channel configured; never hint at its identity.
    return errorPage(
      501,
      'Browser download not configured',
      'Browser download is not set up for this file. Use "Get file in Telegram" on the share page instead.',
    );
  }

  // 1) Fetch the public post embed page server-side (fresh CDN token).
  let embedHtml;
  try {
    const embedRes = await fetch(
      `https://t.me/${channelUsername}/${row.channel_message_id}?embed=1&mode=tme`,
      { headers: { 'User-Agent': EMBED_USER_AGENT, Accept: 'text/html' } },
    );
    if (!embedRes.ok) throw new Error(`embed HTTP ${embedRes.status}`);
    embedHtml = await embedRes.text();
  } catch (err) {
    console.error(`ai-drop: proxy embed fetch failed for bot file ${row.id}:`, err.message);
    return errorPage(502, 'Download unavailable', 'Could not reach Telegram just now. Try again, or use "Get file in Telegram" on the share page.');
  }

  // 2) Extract the CDN media URL (documents have none -> honest 422).
  let cdnUrl = extractEmbedMediaUrl(embedHtml, row.kind);
  if (!cdnUrl) {
    // Some posts expose the stream only on the plain embed / post page.
    for (const suffix of ['?embed=1', '']) {
      try {
        const alt = await fetch(
          `https://t.me/${encodeURIComponent(channelUsername)}/${row.channel_message_id}${suffix}`,
          { headers: { 'User-Agent': EMBED_USER_AGENT } },
        );
        if (!alt.ok) continue;
        cdnUrl = extractEmbedMediaUrl(await alt.text(), row.kind);
        if (cdnUrl) break;
      } catch { /* try next variant */ }
    }
  }
  if (!cdnUrl) {
    return errorPage(
      422,
      'Browser download not available for this file',
      'Telegram does not offer a browser stream for this file (documents and large videos). ' +
        'Use "Get file in Telegram" on the share page — the bot will send it to you in Telegram.',
    );
  }

  // 3) Stream CDN -> Worker -> downloader, forwarding Range for resume/seek.
  const rangeHeader = request.headers.get('Range');
  const upstreamHeaders = { 'User-Agent': EMBED_USER_AGENT };
  if (rangeHeader) upstreamHeaders.Range = rangeHeader;
  let upstream;
  try {
    upstream = await fetch(cdnUrl, { method: request.method, headers: upstreamHeaders });
    if (request.method === 'HEAD' && (upstream.status === 405 || upstream.status === 501)) {
      // Some CDNs refuse HEAD; fall back to GET and discard the body.
      upstream = await fetch(cdnUrl, { method: 'GET', headers: upstreamHeaders });
      await upstream.body?.cancel().catch(() => {});
      upstream = new Response(null, { status: upstream.status, headers: upstream.headers });
    }
  } catch (err) {
    console.error(`ai-drop: proxy CDN fetch failed for bot file ${row.id}:`, err.message);
    return errorPage(502, 'Download unavailable', 'Could not reach Telegram just now. Try again, or use "Get file in Telegram" on the share page.');
  }
  if (upstream.status !== 200 && upstream.status !== 206 && upstream.status !== 416) {
    await upstream.body?.cancel().catch(() => {});
    console.error(`ai-drop: proxy CDN HTTP ${upstream.status} for bot file ${row.id}`);
    return errorPage(502, 'Download unavailable', 'Telegram did not serve this file just now. Try again, or use "Get file in Telegram" on the share page.');
  }

  // Count a download once per transfer, not per Range chunk: only plain
  // GETs and ranges starting at byte 0.
  const countsAsDownload =
    request.method === 'GET' && (!rangeHeader || /^bytes=0-/.test(rangeHeader.trim()));
  if (countsAsDownload && upstream.status !== 416) {
    try {
      await env.DB.prepare('UPDATE bot_files SET downloads = downloads + 1 WHERE id = ?').bind(row.id).run();
    } catch { /* counting must never break the download */ }
  }

  const upstreamType = upstream.headers.get('Content-Type');
  const headers = {
    // Prefer a real upstream type; fall back to the stored mime.
    'Content-Type':
      upstreamType && !/octet-stream/i.test(upstreamType)
        ? safeContentType(upstreamType)
        : safeContentType(row.mime),
    'Content-Disposition': contentDisposition(row.filename),
    'Accept-Ranges': upstream.headers.get('Accept-Ranges') || 'bytes',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    ...corsHeaders(request, env),
  };
  for (const name of ['Content-Length', 'Content-Range']) {
    const value = upstream.headers.get(name);
    if (value) headers[name] = value;
  }
  // Deliberately no Location / Link headers: the t.me post URL and the
  // CDN URL must never reach the downloader.
  return new Response(request.method === 'HEAD' ? null : upstream.body, {
    status: upstream.status,
    headers,
  });
}

/**
 * Telegram bot webhook. Three jobs:
 *  1. Register direct-uploaded parts: the browser posts parts straight to
 *     api.telegram.org and cannot read the response (no CORS), so the
 *     channel_post update is the only source of message_id / file_id.
 *  2. Bot-app big files: private-chat media from authorized uploaders,
 *     /start <token> delivery, /myid.
 *  3. Inline expiry-button callbacks for bot-app files.
 * Always answer 200 for updates we ignore, so Telegram does not retry
 * them; only a bad webhook secret (when WEBHOOK_SECRET is set) gets 403.
 * Register with allowed_updates ["channel_post","message","callback_query"].
 */
async function telegramWebhook(request, env, ctx) {
  if (env.WEBHOOK_SECRET) {
    const presented = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
    const ok = safeEqual(await sha256Hex(presented), await sha256Hex(String(env.WEBHOOK_SECRET)));
    if (!ok) return json(request, env, 403, { error: 'bad_webhook_secret' });
  }
  let update;
  try {
    update = await request.json();
  } catch {
    return json(request, env, 200, { ok: true, ignored: 'bad_json' });
  }
  if (update?.callback_query) {
    return handleBotCallback(request, env, update.callback_query);
  }
  const msg = update?.channel_post || update?.message;
  // Bot-app mode lives in private chats; part registration lives in the
  // storage channel. A part message relayed/direct-posted to the channel
  // never has chat.type 'private', so the two paths cannot collide.
  if (update?.message && msg?.chat?.type === 'private') {
    return handleBotPrivateMessage(request, env, msg, ctx);
  }
  const parsed = parseDirectCaption(msg?.caption);
  if (!msg?.document?.file_id || !msg?.message_id || !parsed) {
    return json(request, env, 200, { ok: true, ignored: 'not_a_part' });
  }
  if (String(msg.chat?.id) !== String(env.CHAT_ID)) {
    return json(request, env, 200, { ok: true, ignored: 'wrong_chat' });
  }
  const file = await env.DB.prepare('SELECT * FROM files WHERE id = ?').bind(parsed.uploadId).first();
  if (!file) {
    // Unknown upload (another deployment sharing the channel, or already
    // cleaned up). Never delete messages we cannot attribute.
    return json(request, env, 200, { ok: true, ignored: 'unknown_upload' });
  }

  const ignoreAndDelete = async (reason) => {
    // Attributable to a known upload but unusable (wrong size/index, or the
    // upload already finished): remove it so retries don't orphan copies
    // in the channel. Best effort — the link/metadata stay correct either way.
    await telegramDeleteMessage(env, msg.message_id);
    return json(request, env, 200, { ok: true, ignored: reason });
  };

  if (parsed.partCount !== file.part_count || parsed.index < 0 || parsed.index >= file.part_count) {
    return ignoreAndDelete('part_mismatch');
  }
  const expected = planParts(file.size, file.part_size)[parsed.index].length;
  if (msg.document.file_size !== expected) {
    return ignoreAndDelete('wrong_size');
  }

  const existing = await env.DB
    .prepare('SELECT * FROM parts WHERE file_id = ? AND idx = ?')
    .bind(file.id, parsed.index)
    .first();
  if (existing) {
    if (existing.message_id === msg.message_id) {
      // Same message seen twice (e.g. worker-relay part + its webhook echo).
      return json(request, env, 200, { ok: true, registered: true, index: parsed.index, duplicate: false });
    }
    // A second copy of a part we already have (browser retried before the
    // first confirmation landed): keep the first, delete the duplicate.
    await telegramDeleteMessage(env, msg.message_id);
    return json(request, env, 200, { ok: true, registered: true, index: parsed.index, duplicate: true });
  }
  if (file.status !== 'uploading') {
    return ignoreAndDelete('upload_not_in_progress');
  }
  try {
    await env.DB
      .prepare('INSERT INTO parts (file_id, idx, message_id, telegram_file_id, size) VALUES (?, ?, ?, ?, ?)')
      .bind(file.id, parsed.index, msg.message_id, msg.document.file_id, expected)
      .run();
  } catch {
    // Lost a race with a concurrent registration of the same part: keep
    // whichever row won, delete our copy if it is not the winner.
    const winner = await env.DB
      .prepare('SELECT * FROM parts WHERE file_id = ? AND idx = ?')
      .bind(file.id, parsed.index)
      .first();
    if (winner && winner.message_id !== msg.message_id) {
      await telegramDeleteMessage(env, msg.message_id);
      return json(request, env, 200, { ok: true, registered: true, index: parsed.index, duplicate: true });
    }
    if (!winner) return json(request, env, 200, { ok: true, ignored: 'insert_failed' });
  }
  return json(request, env, 200, { ok: true, registered: true, index: parsed.index, duplicate: false });
}

async function uploadPart(request, env, uploadId, indexRaw) {
  const { file, error } = await loadUploadForKey(request, env, uploadId);
  if (error) return error;
  if (file.status !== 'uploading') {
    return json(request, env, 409, { error: 'already_completed' });
  }
  const index = Number(indexRaw);
  if (!Number.isSafeInteger(index) || index < 0 || index >= file.part_count) {
    return json(request, env, 400, { error: 'bad_part_index' });
  }
  const expected = planParts(file.size, file.part_size)[index].length;
  const declaredHeader = request.headers.get('Content-Length');
  const declared = declaredHeader === null ? NaN : Number(declaredHeader);
  if (Number.isFinite(declared) && declared !== expected) {
    return json(request, env, 400, { error: 'bad_part_size', detail: `Part ${index} must be exactly ${expected} bytes.` });
  }
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength !== expected) {
    return json(request, env, 400, { error: 'bad_part_size', detail: `Part ${index} must be exactly ${expected} bytes.` });
  }

  // Idempotent retry: upload the replacement first, then delete the old
  // message, so a failed retry never loses the part we already had and a
  // successful one never orphans a duplicate in the channel.
  const existing = await env.DB
    .prepare('SELECT * FROM parts WHERE file_id = ? AND idx = ?')
    .bind(file.id, index)
    .first();
  let sent;
  try {
    sent = await telegramSendPart(env, file.id, index, file.part_count, bytes);
  } catch (err) {
    return json(request, env, 502, { error: 'telegram_upload_failed', detail: err.message });
  }
  await env.DB
    .prepare(
      `INSERT INTO parts (file_id, idx, message_id, telegram_file_id, size) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(file_id, idx) DO UPDATE SET message_id = excluded.message_id,
         telegram_file_id = excluded.telegram_file_id, size = excluded.size`,
    )
    .bind(file.id, index, sent.messageId, sent.fileId, expected)
    .run();
  if (existing && existing.message_id !== sent.messageId) {
    await telegramDeleteMessage(env, existing.message_id); // best effort
  }
  return json(request, env, 200, { ok: true, index, size: expected });
}

/**
 * Explicitly register a part the browser posted to the channel itself
 * (MTProto fast upload). This exists because a bot does NOT receive
 * channel_post webhook updates for messages it posts itself, so
 * webhook-only registration never fires for bot-posted parts and the
 * upload stalls at "confirmed 0/N parts" (seen live 2026-12-24).
 *
 * The browser sends only the message id; the Worker verifies the actual
 * channel message server-side before trusting it. Verification uses
 * forwardMessage (not copyMessage, which returns only {message_id} —
 * no document/caption to validate): forwarding the message within the
 * channel returns the full Message, and the forwarded copy becomes the
 * registered part message while the original is deleted, so the channel
 * holds exactly one copy either way.
 */
async function registerPart(request, env, uploadId, indexRaw) {
  const { file, error } = await loadUploadForKey(request, env, uploadId);
  if (error) return error;
  if (file.status !== 'uploading') {
    return json(request, env, 409, { error: 'already_completed' });
  }
  const index = Number(indexRaw);
  if (!Number.isSafeInteger(index) || index < 0 || index >= file.part_count) {
    return json(request, env, 400, { error: 'bad_part_index' });
  }
  let body;
  try { body = await request.json(); } catch { body = null; }
  const messageId = body?.messageId;
  if (!Number.isSafeInteger(messageId) || messageId <= 0) {
    return json(request, env, 400, { error: 'bad_message_id', detail: 'Body must be JSON {messageId: <positive integer>}.' });
  }
  const expected = planParts(file.size, file.part_size)[index].length;
  const existing = await env.DB
    .prepare('SELECT * FROM parts WHERE file_id = ? AND idx = ?')
    .bind(file.id, index)
    .first();

  let copy;
  try {
    copy = await telegram(env, 'forwardMessage', {
      chat_id: env.CHAT_ID,
      from_chat_id: env.CHAT_ID,
      message_id: messageId,
      disable_notification: true,
    });
  } catch (err) {
    // Idempotent re-register: the first call deleted the original, so a
    // repeat with the same id cannot forward it again — but the part is
    // already registered, which is all the caller needs to know.
    if (existing) {
      return json(request, env, 200, { ok: true, registered: true, index, duplicate: true });
    }
    return json(request, env, 422, {
      error: 'message_not_found',
      detail: `Telegram could not forward message ${messageId} from the storage channel: ${err.telegramDescription || err.message}`,
    });
  }
  const copyId = copy?.message_id;
  if (!copyId) {
    return json(request, env, 502, { error: 'telegram_forward_failed', detail: 'Telegram forwardMessage returned no message.' });
  }

  const parsed = parseDirectCaption(copy.caption);
  const attributable = parsed && parsed.uploadId === file.id;
  const reject = async (errorCode, detail, deleteOriginal) => {
    await telegramDeleteMessage(env, copyId);
    if (deleteOriginal && messageId !== existing?.message_id) {
      await telegramDeleteMessage(env, messageId);
    }
    return json(request, env, 422, { error: errorCode, detail });
  };
  if (!copy.document?.file_id || !parsed || !attributable) {
    // Not a part of this upload (foreign caption / other upload / not a
    // document): remove only our verification copy, never the original —
    // it may belong to someone else's upload.
    return reject('part_mismatch', 'That channel message is not a part of this upload.', false);
  }
  if (parsed.index !== index || parsed.partCount !== file.part_count) {
    return reject('part_mismatch', `Caption says part ${parsed.index}/${parsed.partCount}, expected ${index}/${file.part_count}.`, true);
  }
  if (copy.document.file_size !== expected) {
    return reject('wrong_size', `Part ${index} must be exactly ${expected} bytes, message has ${copy.document.file_size}.`, true);
  }

  if (existing) {
    // Already registered (retry / duplicate post): keep the first copy,
    // delete the verification copy and the duplicate original — unless
    // the "original" IS the registered message, which must stay.
    await telegramDeleteMessage(env, copyId);
    if (messageId !== existing.message_id) await telegramDeleteMessage(env, messageId);
    return json(request, env, 200, { ok: true, registered: true, index, duplicate: true });
  }
  try {
    await env.DB
      .prepare('INSERT INTO parts (file_id, idx, message_id, telegram_file_id, size) VALUES (?, ?, ?, ?, ?)')
      .bind(file.id, index, copyId, copy.document.file_id, expected)
      .run();
  } catch {
    const winner = await env.DB
      .prepare('SELECT * FROM parts WHERE file_id = ? AND idx = ?')
      .bind(file.id, index)
      .first();
    if (winner) {
      if (winner.message_id !== copyId) await telegramDeleteMessage(env, copyId);
      if (winner.message_id !== messageId) await telegramDeleteMessage(env, messageId);
      return json(request, env, 200, { ok: true, registered: true, index, duplicate: true });
    }
    await telegramDeleteMessage(env, copyId);
    return json(request, env, 500, { error: 'register_failed', detail: 'Could not store the part registration.' });
  }
  // Registered copy is canonical now; remove the browser-posted original
  // so the channel holds exactly one message per part.
  await telegramDeleteMessage(env, messageId);
  return json(request, env, 200, { ok: true, registered: true, index, duplicate: false });
}

async function completeUpload(request, env, uploadId) {
  const { file, error } = await loadUploadForKey(request, env, uploadId);
  if (error) return error;
  if (file.status !== 'uploading') {
    // The share token is only stored hashed, so it cannot be re-issued.
    return json(request, env, 409, { error: 'already_completed', detail: 'This upload was already completed; its link cannot be shown again.' });
  }
  const { results: parts } = await env.DB
    .prepare('SELECT idx, size FROM parts WHERE file_id = ? ORDER BY idx ASC')
    .bind(file.id)
    .all();
  const plan = planParts(file.size, file.part_size);
  const complete =
    parts.length === plan.length &&
    parts.every((p, i) => p.idx === plan[i].index && p.size === plan[i].length);
  if (!complete) {
    const have = new Set(parts.map((p) => p.idx));
    const missing = plan.filter((p) => !have.has(p.index)).map((p) => p.index);
    return json(request, env, 400, { error: 'missing_parts', missing });
  }
  const shareToken = randomToken();
  const deleteKey = randomToken();
  const completedAt = nowS();
  const expiresAt = completedAt + file.ttl_seconds;
  await env.DB
    .prepare(
      `UPDATE files SET status = 'ready', token_hash = ?, delete_key_hash = ?, expires_at = ?, completed_at = ?
       WHERE id = ?`,
    )
    .bind(await sha256Hex(shareToken), await sha256Hex(deleteKey), expiresAt, completedAt, file.id)
    .run();
  const origin = new URL(request.url).origin;
  return json(request, env, 200, {
    url: `${origin}/f/${shareToken}/${encodeURIComponent(file.filename)}`,
    filename: file.filename,
    size: file.size,
    expiresAt,
    deleteKey,
  });
}

async function deleteByToken(request, env, token) {
  const file = await env.DB
    .prepare('SELECT * FROM files WHERE token_hash = ?')
    .bind(await sha256Hex(token))
    .first();
  if (!file || file.status !== 'ready') {
    return json(request, env, 404, { error: 'not_found' });
  }
  if (!(await keyMatches(request.headers.get('X-Delete-Key'), file.delete_key_hash))) {
    return json(request, env, 403, { error: 'bad_delete_key' });
  }
  const result = await destroyFile(env, file);
  return json(request, env, 200, { ok: true, messagesDeleted: result.deleted, undeletableParts: result.undeletable });
}

async function download(request, env, token, ctx) {
  const file = await env.DB
    .prepare('SELECT * FROM files WHERE token_hash = ?')
    .bind(await sha256Hex(token))
    .first();
  if (!file || file.status !== 'ready') {
    return json(request, env, 404, { error: 'not_found', detail: 'File not found or expired.' });
  }
  if (file.expires_at <= nowS()) {
    scheduleFileDeletion(ctx, env, file); // delete part messages now, don't wait for cron
    return json(request, env, 410, { error: 'expired', detail: 'This link has expired.' });
  }

  const range = parseRange(request.headers.get('Range'), file.size);
  if (range === 'unsatisfiable') {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${file.size}`, ...corsHeaders(request, env) },
    });
  }
  const start = range ? range.start : 0;
  const end = range ? range.end : file.size - 1;
  const length = end - start + 1;

  const headers = {
    'Content-Type': file.content_type || 'application/octet-stream',
    'Content-Disposition': contentDisposition(file.filename),
    'Content-Length': String(length),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    ...corsHeaders(request, env),
  };
  if (range) headers['Content-Range'] = `bytes ${start}-${end}/${file.size}`;

  if (request.method === 'HEAD') {
    return new Response(null, { status: range ? 206 : 200, headers });
  }

  const { results: parts } = await env.DB
    .prepare('SELECT * FROM parts WHERE file_id = ? ORDER BY idx ASC')
    .bind(file.id)
    .all();
  const byIndex = new Map(parts.map((p) => [p.idx, p]));
  const needed = rangeToParts(start, end, file.part_size, file.part_count);

  // Stream parts in order. Per part: getFile (resolve a temporary path),
  // then fetch the bytes. Ask Telegram for just the sub-range we need; if
  // it ignores Range and sends the whole part, slice the stream ourselves.
  const stream = new ReadableStream({
    async start(controller) {
      try {
        for (const need of needed) {
          const part = byIndex.get(need.index);
          if (!part) throw new Error(`Missing part ${need.index}`);
          const info = await telegram(env, 'getFile', { file_id: part.telegram_file_id });
          if (!info?.file_path) throw new Error('Telegram getFile returned no file_path');
          const upstream = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${info.file_path}`, {
            headers: { Range: `bytes=${need.skip}-${need.skip + need.take - 1}` },
          });
          if (!upstream.ok && upstream.status !== 206) {
            throw new Error(`Telegram file download failed: HTTP ${upstream.status}`);
          }
          const honoredRange = upstream.status === 206;
          let toSkip = honoredRange ? 0 : need.skip;
          let remaining = need.take;
          const reader = upstream.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            let chunk = value;
            if (toSkip > 0) {
              if (chunk.byteLength <= toSkip) {
                toSkip -= chunk.byteLength;
                continue;
              }
              chunk = chunk.subarray(toSkip);
              toSkip = 0;
            }
            if (chunk.byteLength > remaining) chunk = chunk.subarray(0, remaining);
            if (chunk.byteLength > 0) {
              controller.enqueue(chunk);
              remaining -= chunk.byteLength;
            }
            if (remaining <= 0) {
              await reader.cancel().catch(() => {});
              break;
            }
          }
          if (remaining > 0) throw new Error(`Part ${need.index} ended ${remaining} bytes early`);
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });

  return new Response(stream, { status: range ? 206 : 200, headers });
}

// ---------------------------------------------------------------------------
// Cron cleanup: expired files + abandoned uploads
// ---------------------------------------------------------------------------

export async function cleanupExpired(env, now = nowS()) {
  const { results: files } = await env.DB
    .prepare(
      `SELECT * FROM files
       WHERE (status = 'ready' AND expires_at <= ?) OR (status = 'uploading' AND created_at < ?)
       ORDER BY created_at ASC LIMIT ?`,
    )
    .bind(now, now - INCOMPLETE_UPLOAD_MAX_AGE_S, CRON_FILE_LIMIT)
    .all();
  let messageBudget = CRON_MESSAGE_BUDGET;
  const summary = { examined: files.length, removed: 0, undeletableParts: 0, deferred: 0 };
  for (const file of files) {
    if (messageBudget <= 0) {
      summary.deferred++;
      continue;
    }
    // Respect the per-request subrequest budget: a 12-part file costs 12
    // deleteMessage calls, so stop starting files we cannot finish.
    if (file.part_count > messageBudget && summary.removed > 0) {
      summary.deferred++;
      continue;
    }
    messageBudget -= file.part_count;
    const result = await destroyFile(env, file);
    summary.undeletableParts += result.undeletable;
    if (result.deleted) summary.removed++;
    else summary.deferred++;
  }

  // Bot-app big files: delete the channel copy (and best-effort the
  // original in the uploader's bot chat), then mark expired. The row is
  // kept so landing pages answer 410 instead of 404. Copies already
  // delivered to downloaders' chats cannot be recalled — expiry only
  // stops new deliveries and removes the channel copy.
  summary.botFilesExamined = 0;
  summary.botFilesRemoved = 0;
  summary.botFilesDeferred = 0;
  const { results: botFiles } = await env.DB
    .prepare(
      `SELECT * FROM bot_files WHERE status = 'ready' AND expires_at <= ?
       ORDER BY expires_at ASC LIMIT ?`,
    )
    .bind(now, CRON_FILE_LIMIT)
    .all();
  summary.botFilesExamined = botFiles.length;
  for (const row of botFiles) {
    // Channel copy + source message = up to 2 deleteMessage calls.
    if (messageBudget < 2 && summary.botFilesRemoved + summary.removed > 0) {
      summary.botFilesDeferred++;
      continue;
    }
    messageBudget -= 2;
    // deleteBotFileRow only marks the row expired once the channel copy
    // is confirmed gone; failures stay 'ready' and are retried (and
    // logged) on the next run — the file must not silently stay in the
    // channel. The link already refuses via expires_at either way.
    const { removed, channelOutcome } = await deleteBotFileRow(env, row);
    if (channelOutcome === 'undeletable') summary.undeletableParts++;
    if (removed) summary.botFilesRemoved++;
    else summary.botFilesDeferred++;
  }
  return summary;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export async function handleRequest(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(request, env) });
  }
  if ((path === '/api/health' || (path === '/' && !env.ASSETS)) && request.method === 'GET') {
    const { partSize, maxFileBytes, allowPublicDirectUpload } = config(env);
    return json(request, env, 200, {
      status: 'ok',
      service: 'ai-drop-telegram',
      partSize,
      maxFileBytes,
      ttlOptions: TTL_OPTIONS,
      // Whether a browser may lease the bot token for direct upload
      // (still PIN-gated unless public direct upload was explicitly allowed).
      directUploadLease: Boolean(env.UPLOAD_PIN) || allowPublicDirectUpload,
      // Whether fast MTProto browser upload is configured (values never exposed).
      mtprotoUpload: Boolean(env.TG_API_ID && env.TG_API_HASH),
      // Bot-app big-file mode (send up to 2 GB to the bot in Telegram).
      botApp: {
        botUsername: config(env).botUsername || null,
        // Never publish the storage channel username: proxy downloaders
        // must not learn the actual t.me channel/message link.
        proxyDownload: Boolean(config(env).channelUsername),
        authorizedUploaders: config(env).allowedUploaderIds.size,
      },
    });
  }
  if (path === '/api/uploads' && request.method === 'POST') return initUpload(request, env);
  if (path === '/api/direct-upload/lease' && request.method === 'POST') return directUploadLease(request, env);
  if (path === '/telegram/webhook' && request.method === 'POST') return telegramWebhook(request, env, ctx);

  let m = /^\/api\/uploads\/([^/]+)\/parts\/(\d+)\/register$/.exec(path);
  if (m && request.method === 'POST') return registerPart(request, env, decodeURIComponent(m[1]), m[2]);

  m = /^\/api\/uploads\/([^/]+)\/parts\/(\d+)$/.exec(path);
  if (m && request.method === 'PUT') return uploadPart(request, env, decodeURIComponent(m[1]), m[2]);

  m = /^\/api\/uploads\/([^/]+)\/complete$/.exec(path);
  if (m && request.method === 'POST') return completeUpload(request, env, decodeURIComponent(m[1]));

  // Status polling for direct-upload confirmation (both spellings accepted;
  // the id is the uploadId from init, auth is the upload key).
  m = /^\/api\/(?:uploads|files)\/([^/]+)\/status$/.exec(path);
  if (m && request.method === 'GET') return uploadStatus(request, env, decodeURIComponent(m[1]));

  m = /^\/api\/files\/([^/]+)$/.exec(path);
  if (m && request.method === 'DELETE') return deleteByToken(request, env, decodeURIComponent(m[1]));

  m = /^\/s\/([^/]+)\/download$/.exec(path);
  if (m && (request.method === 'GET' || request.method === 'HEAD')) {
    return botFileProxyDownload(request, env, decodeURIComponent(m[1]), ctx);
  }

  m = /^\/s\/([^/]+)$/.exec(path);
  if (m && request.method === 'GET') return botFileLanding(request, env, decodeURIComponent(m[1]), ctx);

  m = /^\/f\/([^/]+)(?:\/.*)?$/.exec(path);
  if (m && (request.method === 'GET' || request.method === 'HEAD')) {
    return download(request, env, decodeURIComponent(m[1]), ctx);
  }

  // Static frontend (Workers Assets): serve index.html/app.js/etc. from
  // the same origin as the API when the ASSETS binding is configured.
  if (env.ASSETS && (request.method === 'GET' || request.method === 'HEAD')) {
    return env.ASSETS.fetch(request);
  }
  return json(request, env, 404, { error: 'not_found' });
}

export default {
  async fetch(request, env, ctx) {
    if (!env.BOT_TOKEN || !env.CHAT_ID || !env.DB) {
      return json(request, env, 500, {
        error: 'not_configured',
        detail: 'Set the BOT_TOKEN secret, CHAT_ID var and D1 binding (see README).',
      });
    }
    try {
      return await handleRequest(request, env, ctx);
    } catch (err) {
      console.error('ai-drop-telegram error:', err);
      return json(request, env, 500, { error: 'internal_error', detail: 'Something went wrong on the server.' });
    }
  },
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(
      cleanupExpired(env).then((summary) => console.log('ai-drop cleanup:', JSON.stringify(summary))),
    );
  },
};
