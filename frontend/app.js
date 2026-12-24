// Nexus Drop frontend — chunked upload for ai-drop-telegram.
//
// Flow: POST /api/uploads (init) -> upload each 19 MB part -> complete ->
// share link. Parts travel one of two ways (config.js UPLOAD_MODE):
//   direct: browser -> api.telegram.org on the visitor's own connection.
//           The Worker leases the bot token (PIN-gated; kept in memory
//           only, never localStorage), and confirms each part via the bot
//           webhook because api.telegram.org sends no CORS headers, so
//           this page cannot read sendDocument responses.
//   worker: browser -> Cloudflare Worker -> Telegram (token never leaves
//           the server).
//   auto:   direct first, unconfirmed parts fall back to worker relay.
// Downloads always stream back through the Worker until the link expires.

const dropZone = document.getElementById('dropZone');
const fileInput = document.getElementById('fileInput');
const filePreview = document.getElementById('filePreview');
const fileNameEl = document.getElementById('fileName');
const fileSizeEl = document.getElementById('fileSize');
const clearFileBtn = document.getElementById('clearFileBtn');
const retentionSelect = document.getElementById('retentionSelect');
const uploadBtn = document.getElementById('uploadBtn');
const statusBar = document.getElementById('statusBar');
const progressFill = document.getElementById('progressFill');
const statusText = document.getElementById('statusText');
const resultBox = document.getElementById('resultBox');
const directUrlOutput = document.getElementById('directUrlOutput');
const copyBtn = document.getElementById('copyBtn');
const expiryNote = document.getElementById('expiryNote');
const historyList = document.getElementById('historyList');
const activeCount = document.getElementById('activeCount');
const bigFileBotBtn = document.getElementById('bigFileBotBtn');
const bigFileNote = document.getElementById('bigFileNote');

let selectedFile = null;
const STORAGE_KEY = 'nexus_drop_relays';
const PIN_KEY = 'nexus_drop_pin';

const getConfig = () => ({
  API_BASE: (window.NEXUS_CONFIG?.API_BASE || '').replace(/\/$/, ''),
  MAX_FILE_SIZE_MB: window.NEXUS_CONFIG?.MAX_FILE_SIZE_MB || 400,
  UPLOAD_MODE: ['direct', 'worker', 'auto'].includes(window.NEXUS_CONFIG?.UPLOAD_MODE)
    ? window.NEXUS_CONFIG.UPLOAD_MODE
    : 'auto',
  BOT_USERNAME: String(window.NEXUS_CONFIG?.BOT_USERNAME || '').replace(/^@/, '').trim(),
});

// Direct-upload tuning: Bot API parts in flight, poll the Worker for
// webhook confirmations, bounded retries.
const DIRECT_CONCURRENCY = 6;
// Fast MTProto upload (teleproto, the maintained GramJS fork — GramJS
// itself is archived and its jsDelivr bundle fails on Node built-ins).
// Lazy-loaded from a pinned CDN bundle only when an upload actually uses
// it, so page load stays light. No SRI: jsDelivr +esm bundles are
// dynamically generated and jsDelivr explicitly warns against SRI on them.
// esm.sh bundle (not jsDelivr +esm): it includes a complete Buffer
// polyfill with readBigInt64LE, which MTProto parsing needs in browsers.
const MTPROTO_CDN_URL = 'https://esm.sh/teleproto@1.237.0?bundle-deps';
// 2 parts x 4 MTProto workers = 8 parallel chunk streams (app-like),
// while only two 19 MB part Files are being read at once — reasonable
// memory on a phone. More parts mostly contend on the same uplink.
const MTPROTO_PART_CONCURRENCY = 4;
const MTPROTO_WORKERS_PER_PART = 8;
const MTPROTO_CONNECT_TIMEOUT_MS = 45_000;
const DIRECT_CONFIRM_TIMEOUT_MS = 30_000;
const DIRECT_POLL_MS = 2_000;

const formatBytes = (bytes) => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(2)} MB`;
};

const formatRemaining = (expiresAt) => {
  const diff = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
  if (diff === 0) return 'EXPIRED';
  const d = Math.floor(diff / 86400);
  const h = Math.floor((diff % 86400) / 3600);
  const m = Math.floor((diff % 3600) / 60);
  const s = diff % 60;
  if (d > 0) return `${d}d ${h}h left`;
  return h > 0 ? `${h}h ${m}m left` : `${m}m ${s}s left`;
};

const copyText = async (text) => {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const temp = document.createElement('textarea');
    temp.value = text;
    document.body.appendChild(temp);
    temp.select();
    document.execCommand('copy');
    document.body.removeChild(temp);
  }
};

const loadHistory = () => {
  let raw = [];
  try { raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]'); } catch { raw = []; }
  const active = raw.filter((item) => item.expiresAt > Date.now());
  localStorage.setItem(STORAGE_KEY, JSON.stringify(active));
  activeCount.textContent = `${active.length} file${active.length === 1 ? '' : 's'}`;

  if (!active.length) {
    historyList.innerHTML = '<p class="empty-state">No active files yet. Upload one to test.</p>';
    return;
  }

  historyList.innerHTML = '';
  active.forEach((item) => {
    const row = document.createElement('div');
    row.className = 'history-item';

    const info = document.createElement('div');
    info.className = 'history-info';

    const link = document.createElement('a');
    link.href = item.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = item.name;

    const meta = document.createElement('span');
    meta.className = 'mono';
    meta.textContent = `${formatBytes(item.size)} • ${formatRemaining(item.expiresAt)}`;

    const actions = document.createElement('div');
    actions.className = 'history-actions';

    const btn = document.createElement('button');
    btn.className = 'btn-secondary';
    btn.textContent = 'COPY';
    btn.addEventListener('click', async () => {
      await copyText(item.url);
      btn.textContent = 'COPIED!';
      setTimeout(() => { btn.textContent = 'COPY'; }, 1500);
    });
    actions.appendChild(btn);

    // Entries created by this version carry a delete key; older ones don't.
    if (item.deleteKey && item.token) {
      const del = document.createElement('button');
      del.className = 'btn-secondary btn-delete';
      del.textContent = 'DELETE';
      del.addEventListener('click', async () => {
        if (!confirm(`Delete "${item.name}" now? The link will stop working immediately.`)) return;
        del.disabled = true;
        del.textContent = '…';
        try {
          const res = await fetch(`${getConfig().API_BASE}/api/files/${encodeURIComponent(item.token)}`, {
            method: 'DELETE',
            headers: { 'X-Delete-Key': item.deleteKey },
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const history = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]')
            .filter((h) => h.url !== item.url);
          localStorage.setItem(STORAGE_KEY, JSON.stringify(history));
          loadHistory();
        } catch (err) {
          del.disabled = false;
          del.textContent = 'DELETE';
          alert(`Delete failed: ${err.message}`);
        }
      });
      actions.appendChild(del);
    }

    info.appendChild(link);
    info.appendChild(meta);
    row.appendChild(info);
    row.appendChild(actions);
    historyList.appendChild(row);
  });
};

const setFile = (file) => {
  if (!file) return;
  const { MAX_FILE_SIZE_MB } = getConfig();
  const maxBytes = MAX_FILE_SIZE_MB * 1024 * 1024;
  if (file.size === 0) {
    alert('That file is empty.');
    return;
  }
  if (file.size > maxBytes) {
    alert(`File exceeds ${MAX_FILE_SIZE_MB} MB limit.`);
    return;
  }
  selectedFile = file;
  fileNameEl.textContent = file.name;
  fileSizeEl.textContent = formatBytes(file.size);
  filePreview.classList.remove('hidden');
  uploadBtn.disabled = false;
  resultBox.classList.add('hidden');
};

dropZone.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', (e) => setFile(e.target.files[0]));
dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropZone.classList.add('dragover');
});
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropZone.classList.remove('dragover');
  setFile(e.dataTransfer.files[0]);
});

clearFileBtn.addEventListener('click', () => {
  selectedFile = null;
  fileInput.value = '';
  filePreview.classList.add('hidden');
  uploadBtn.disabled = true;
});

// --- API helpers -----------------------------------------------------------

async function apiJson(path, options = {}) {
  const res = await fetch(`${getConfig().API_BASE}${path}`, options);
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON error body */ }
  if (!res.ok) {
    const err = new Error(data?.detail || data?.error || `Request failed (HTTP ${res.status})`);
    err.status = res.status;
    err.code = data?.error;
    throw err;
  }
  return data;
}

// Init, asking for the upload PIN once if the Worker requires one.
// Returns {init, pin} — the PIN is reused for the direct-upload lease so
// the user is not prompted twice.
async function initUpload(file, ttlSeconds) {
  const attempt = (pin) => apiJson('/api/uploads', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(pin ? { 'X-Upload-Pin': pin } : {}),
    },
    body: JSON.stringify({
      filename: file.name,
      size: file.size,
      contentType: file.type || 'application/octet-stream',
      ttlSeconds,
    }),
  });
  const storedPin = localStorage.getItem(PIN_KEY) || '';
  try {
    return { init: await attempt(storedPin), pin: storedPin };
  } catch (err) {
    if (err.code !== 'pin_required') throw err;
    const pin = prompt('This drop needs an upload PIN:');
    if (!pin) throw new Error('Upload PIN required.');
    const init = await attempt(pin); // throws if wrong; only remember good PINs
    localStorage.setItem(PIN_KEY, pin);
    return { init, pin };
  }
}

// Lease the bot token for direct upload. ⚠️ The token controls the bot —
// it lives in a local variable for this upload only: never localStorage,
// never logged, never put in the page. The Worker only leases it against
// the correct UPLOAD_PIN (see README security notes).
async function leaseDirectUpload(pin) {
  return apiJson('/api/direct-upload/lease', {
    method: 'POST',
    headers: { ...(pin ? { 'X-Upload-Pin': pin } : {}) },
  });
}

// Register a part the browser posted to the channel itself (MTProto).
// Required because a bot never receives channel_post webhook updates for
// its own posts, so webhook confirmation alone stalls at 0/N parts. The
// Worker verifies the channel message server-side before registering it.
async function registerPart(uploadId, uploadKey, index, messageId) {
  return apiJson(`/api/uploads/${encodeURIComponent(uploadId)}/parts/${index}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Upload-Key': uploadKey },
    body: JSON.stringify({ messageId }),
  });
}

async function fetchUploadStatus(uploadId, uploadKey) {
  return apiJson(`/api/uploads/${encodeURIComponent(uploadId)}/status`, {
    headers: { 'X-Upload-Key': uploadKey },
  });
}

// PUT one part with XHR so we get real upload progress. Resolves on 2xx.
const putPart = (uploadId, uploadKey, index, blob, onProgress) =>
  new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `${getConfig().API_BASE}/api/uploads/${encodeURIComponent(uploadId)}/parts/${index}`, true);
    xhr.setRequestHeader('X-Upload-Key', uploadKey);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
      let detail = `Part ${index + 1} failed (HTTP ${xhr.status})`;
      try {
        const errJson = JSON.parse(xhr.responseText);
        if (errJson.detail) detail = errJson.detail;
      } catch { /* keep default */ }
      const err = new Error(detail);
      err.status = xhr.status;
      reject(err);
    };
    xhr.onerror = () => reject(new Error(`Network error uploading part ${index + 1}.`));
    xhr.send(blob);
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const partBlob = (file, partSize, index) =>
  file.slice(index * partSize, Math.min(file.size, (index + 1) * partSize));

// POST one part straight to Telegram from the browser. api.telegram.org
// sends no CORS headers, so the response is unreadable: XHR fires onerror
// (status 0) even when Telegram accepted the file. A multipart/form-data
// body with no custom headers is a CORS "simple request", so no preflight
// blocks it — the bytes still arrive. We therefore resolve as soon as the
// upload itself finished sending, and treat the part as "sent, awaiting
// confirmation" via the Worker status endpoint (webhook-registered).
const sendPartDirect = (lease, uploadId, index, partCount, blob, onProgress) =>
  new Promise((resolve, reject) => {
    const form = new FormData();
    form.append('chat_id', String(lease.chatId));
    form.append('disable_notification', 'true');
    // Must match the Worker's caption format exactly (aidrop:v1:...).
    form.append('caption', `aidrop:v1:${uploadId}:${index}:${partCount}`);
    form.append('document', blob, `part-${String(index).padStart(4, '0')}.bin`);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `https://api.telegram.org/bot${lease.botToken}/sendDocument`, true);
    // No setRequestHeader calls: any custom header would trigger a CORS
    // preflight that Telegram would reject, blocking the upload entirely.
    let uploadFinished = false;
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded);
    };
    xhr.upload.onload = () => { uploadFinished = true; };
    xhr.onload = () => resolve(); // readable response (unexpected, but fine)
    xhr.onerror = () => {
      // Expected path: response blocked by CORS after a successful send.
      if (uploadFinished) resolve();
      else reject(new Error(`Network error sending part ${index + 1} to Telegram.`));
    };
    xhr.ontimeout = () => {
      if (uploadFinished) resolve();
      else reject(new Error(`Timed out sending part ${index + 1} to Telegram.`));
    };
    xhr.timeout = 10 * 60 * 1000;
    xhr.send(form);
  });

// Poll status until every part is webhook-confirmed or the timeout hits.
// Returns the set of confirmed part indexes.
async function waitForConfirmation(uploadId, uploadKey, partCount, onConfirmed) {
  const deadline = Date.now() + DIRECT_CONFIRM_TIMEOUT_MS;
  for (;;) {
    let received = new Set();
    try {
      const status = await fetchUploadStatus(uploadId, uploadKey);
      received = new Set(status.received);
    } catch { /* transient: keep polling until the deadline */ }
    onConfirmed(received);
    if (received.size >= partCount || Date.now() >= deadline) return received;
    await sleep(DIRECT_POLL_MS);
  }
}


// --- Fast MTProto direct upload -------------------------------------------
// Logs in as the BOT over MTProto (same protocol as the Telegram app:
// parallel chunk streams to the nearest DC), which is far faster than
// Bot API sendDocument. Parts, captions, webhook confirmation and the
// share link are identical to the Bot API path — only the pipe differs.
// Credentials come from the PIN-gated lease, live in memory only, and
// are dropped with the lease. Any failure throws and the caller falls
// back to Bot API direct rounds, then the Worker relay.
async function uploadPartsMtproto(lease, file, uploadId, uploadKey, partSize, partCount, confirmed, markSent, report, partSizes) {
  const lib = await import(/* @vite-ignore */ MTPROTO_CDN_URL);
  const { TelegramClient, Api, sessions } = lib;
  if (!TelegramClient || !sessions?.StringSession) throw new Error('MTProto library failed to load.');
  // Fresh in-memory session per upload: nothing is persisted anywhere.
  const client = new TelegramClient(new sessions.StringSession(''), lease.apiId, lease.apiHash, {
    connectionRetries: 3,
  });
  try {
    await Promise.race([
      client.start({ botAuthToken: lease.botToken }),
      sleep(MTPROTO_CONNECT_TIMEOUT_MS).then(() => { throw new Error('MTProto connect timed out.'); }),
    ]);
    // Entity resolution: a bare -100 chat id usually has no access hash
    // in a fresh bot session, so prefer resolving the public channel by
    // username (leased PIN-gated, never public), then fall back to ids.
    let entity = null;
    const candidates = [
      lease.channelUsername ? `@${lease.channelUsername}` : null,
      lease.channelUsername || null,
      lease.chatId,
      Number(lease.chatId),
    ].filter((c) => c !== null && c !== undefined && c !== '');
    for (const candidate of candidates) {
      try { entity = await client.getEntity(candidate); break; } catch { /* try next */ }
    }
    if (!entity) throw new Error('MTProto could not resolve the storage channel.');

    const missing = [];
    for (let i = 0; i < partCount; i++) if (!confirmed.has(i)) missing.push(i);
    let cursor = 0;
    let failures = 0;
    const sendNext = async () => {
      while (cursor < missing.length) {
        const index = missing[cursor++];
        const name = `part-${String(index).padStart(4, '0')}.bin`;
        try {
          const sent = await client.sendFile(entity, {
            file: new File([partBlob(file, partSize, index)], name, { type: 'application/octet-stream' }),
            // Must match the Worker's caption format exactly (aidrop:v1:...).
            caption: `aidrop:v1:${uploadId}:${index}:${partCount}`,
            forceDocument: true,
            silent: true,
            workers: MTPROTO_WORKERS_PER_PART,
            ...(Api?.DocumentAttributeFilename
              ? { attributes: [new Api.DocumentAttributeFilename({ fileName: name })] }
              : {}),
            progressCallback: (fraction) => {
              markSent(index, Math.floor(fraction * partSizes[index]));
              report(`Fast upload (MTProto) • part ${index + 1}/${partCount}`);
            },
          });
          markSent(index, partSizes[index]);
          // Explicit registration (bot gets no webhook for its own posts).
          const messageId = Number(sent?.id);
          if (!Number.isSafeInteger(messageId) || messageId <= 0) {
            throw new Error(`MTProto sendFile returned no message id for part ${index + 1}.`);
          }
          await registerPart(uploadId, uploadKey, index, messageId);
          confirmed.add(index);
        } catch (err) {
          failures++; // unconfirmed parts fall back to Bot API / relay
          if (!uploadPartsMtproto.lastError) uploadPartsMtproto.lastError = err;
        }
        report(`Fast upload (MTProto) • confirming ${confirmed.size}/${partCount} parts…`);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(MTPROTO_PART_CONCURRENCY, missing.length) }, sendNext),
    );
    if (failures && failures === missing.length) throw uploadPartsMtproto.lastError || new Error('MTProto upload failed for every part.');
  } finally {
    try { await client.disconnect(); } catch { /* already gone */ }
  }
}

async function uploadFile(file, ttlSeconds, onProgress) {
  const { init, pin } = await initUpload(file, ttlSeconds);
  const { uploadId, uploadKey, partSize, partCount } = init;
  const mode = getConfig().UPLOAD_MODE;

  // Per-part sent bytes, for aggregate progress across parallel parts and
  // retries (never let the bar run backwards).
  const sentBytes = new Array(partCount).fill(0);
  const partSizes = Array.from({ length: partCount }, (_, i) => partBlob(file, partSize, i).size);
  const report = (label) =>
    onProgress(sentBytes.reduce((a, b) => a + b, 0), file.size, label);
  const markSent = (index, loaded) => {
    sentBytes[index] = Math.max(sentBytes[index], Math.min(loaded, partSizes[index]));
  };

  const confirmed = new Set();

  // --- Direct path (browser -> Telegram) ----------------------------------
  if (mode !== 'worker') {
    let lease = null;
    try {
      lease = await leaseDirectUpload(pin);
    } catch (err) {
      if (mode === 'direct') {
        throw new Error(`Direct upload unavailable: ${err.message}`);
      }
      // auto: lease refused (e.g. no UPLOAD_PIN configured) -> relay all.
      lease = null;
    }
    if (lease) {
      try {
        // Fast path first when the Worker leased MTProto credentials.
        if (lease.apiId && lease.apiHash) {
          try {
            report('Fast upload (MTProto) • connecting…');
            await uploadPartsMtproto(
              lease, file, uploadId, uploadKey, partSize, partCount, confirmed, markSent, report, partSizes,
            );
            // Parts register explicitly during MTProto upload; only poll
            // status if some are still unconfirmed (webhook completeness).
            if (confirmed.size < partCount) {
              const received = await waitForConfirmation(uploadId, uploadKey, partCount, (set) => {
                for (const i of set) { confirmed.add(i); markSent(i, partSizes[i]); }
                report(`Fast upload (MTProto) • confirmed ${confirmed.size}/${partCount} parts`);
              });
              for (const i of received) confirmed.add(i);
            } else {
              report(`Fast upload (MTProto) • confirmed ${confirmed.size}/${partCount} parts`);
            }
          } catch (err) {
            // MTProto unavailable/failed: Bot API rounds below handle
            // every still-unconfirmed part exactly as before. Surface
            // the reason (sanitized, truncated) so failures are visible.
            const reason = String(err?.errorMessage || err?.message || err || 'unknown')
              .replace(/\d{6,}:[A-Za-z0-9_-]{20,}/g, '[redacted]')
              .slice(0, 120);
            report(`Fast upload failed (${reason}) • falling back`);
            await sleep(4000);
          }
        }
        // Bounded rounds: send unconfirmed parts, wait for webhook
        // confirmation, retry only what is still missing. A late duplicate
        // from an earlier round is deleted server-side by the webhook.
        const maxRounds = mode === 'direct' ? 3 : 2;
        for (let round = 1; round <= maxRounds && confirmed.size < partCount; round++) {
          const missing = [];
          for (let i = 0; i < partCount; i++) if (!confirmed.has(i)) missing.push(i);

          // Small worker pool for parallel part sends.
          let cursor = 0;
          const sendNext = async () => {
            while (cursor < missing.length) {
              const index = missing[cursor++];
              try {
                await sendPartDirect(lease, uploadId, index, partCount, partBlob(file, partSize, index), (loaded) => {
                  markSent(index, loaded);
                  report(`Direct to Telegram • part ${index + 1}/${partCount}`);
                });
                markSent(index, partSizes[index]);
              } catch {
                // Send itself failed; confirmation wait + next round retry
                // (or worker fallback in auto mode) handles it.
              }
              report(`Direct to Telegram • confirming ${confirmed.size}/${partCount} parts…`);
            }
          };
          await Promise.all(
            Array.from({ length: Math.min(DIRECT_CONCURRENCY, missing.length) }, sendNext),
          );

          const received = await waitForConfirmation(uploadId, uploadKey, partCount, (set) => {
            for (const i of set) { confirmed.add(i); markSent(i, partSizes[i]); }
            report(`Direct to Telegram • confirmed ${confirmed.size}/${partCount} parts`);
          });
          for (const i of received) confirmed.add(i);
        }
      } finally {
        lease = null; // drop the bot token reference as soon as possible
      }
      if (confirmed.size < partCount && mode === 'direct') {
        throw new Error(
          `Telegram did not confirm ${partCount - confirmed.size} part(s). ` +
          'Check the bot webhook is set (README: setWebhook) and try again.',
        );
      }
    }
  }

  // --- Worker-relay path (all parts in worker mode; leftovers in auto) ----
  // Sequential: gentler on Telegram flood limits. Each part retries up to
  // 3 times — re-uploading the same index replaces the old message.
  for (let index = 0; index < partCount; index++) {
    if (confirmed.has(index)) continue;
    const blob = partBlob(file, partSize, index);
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await putPart(uploadId, uploadKey, index, blob, (loaded) => {
          markSent(index, loaded);
          report(`Uploading part ${index + 1}/${partCount} via relay`);
        });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (err.status && err.status < 500) break; // client error: retrying won't help
        if (attempt < 3) await sleep(attempt * 2000);
      }
    }
    if (lastErr) throw lastErr;
    confirmed.add(index);
    markSent(index, blob.size);
    report(`Uploading part ${index + 1}/${partCount} via relay`);
  }

  // The Worker only completes when every part is registered, whichever
  // path delivered it.
  return apiJson(`/api/uploads/${encodeURIComponent(uploadId)}/complete`, {
    method: 'POST',
    headers: { 'X-Upload-Key': uploadKey },
  });
}

uploadBtn.addEventListener('click', async () => {
  if (!selectedFile) return;
  const cfg = getConfig();
  if (!cfg.API_BASE || cfg.API_BASE.includes('YOUR-SUBDOMAIN')) {
    alert('Set API_BASE in config.js to your deployed Worker URL first.');
    return;
  }
  const ttlSeconds = parseInt(retentionSelect.value, 10);
  const file = selectedFile;

  uploadBtn.disabled = true;
  statusBar.classList.remove('hidden');
  progressFill.style.width = '0%';
  statusText.textContent = 'Starting upload…';
  resultBox.classList.add('hidden');

  try {
    const startedAt = Date.now();
    const data = await uploadFile(file, ttlSeconds, (loaded, total, label) => {
      const pct = Math.min(99, Math.floor((loaded / total) * 100));
      progressFill.style.width = `${pct}%`;
      const secs = (Date.now() - startedAt) / 1000;
      const speed = secs > 2 && loaded > 0 ? ` • ${(loaded / secs / 1048576).toFixed(2)} MB/s` : '';
      const eta = secs > 2 && loaded > 0 && loaded < total
        ? ` • ~${Math.ceil((total - loaded) / (loaded / secs))}s left` : '';
      statusText.textContent =
        `${label} • ${formatBytes(loaded)} / ${formatBytes(total)} (${pct}%)${speed}${eta}`;
    });

    const expiresAt = data.expiresAt * 1000;
    progressFill.style.width = '100%';
    statusText.textContent = 'Direct link ready (bot-accessible)';
    directUrlOutput.value = data.url;
    expiryNote.textContent = `Auto-deletes: ${new Date(expiresAt).toLocaleString()}`;
    resultBox.classList.remove('hidden');

    // Token is the path segment after /f/ — needed for the DELETE button.
    const token = new URL(data.url).pathname.split('/')[2] || '';
    const history = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    history.unshift({
      name: file.name,
      size: file.size,
      url: data.url,
      token,
      deleteKey: data.deleteKey,
      expiresAt,
    });
    localStorage.setItem(STORAGE_KEY, JSON.stringify(history));
    loadHistory();
  } catch (err) {
    progressFill.style.width = '0%';
    statusText.textContent = `Error: ${err.message}`;
  } finally {
    uploadBtn.disabled = false;
  }
});

copyBtn.addEventListener('click', async () => {
  await copyText(directUrlOutput.value);
  copyBtn.textContent = 'COPIED!';
  setTimeout(() => {
    copyBtn.textContent = 'COPY';
  }, 1500);
});

// Big-file (bot-app) panel: link straight to the bot in Telegram. The
// upload itself happens in the Telegram app (up to 2 GB); this page only
// points people there. A placeholder/invalid username disables the button
// instead of linking somewhere wrong.
(() => {
  if (!bigFileBotBtn) return;
  const username = getConfig().BOT_USERNAME;
  if (/^[A-Za-z0-9_]{5,32}$/.test(username) && username !== 'YOUR_BOT_USERNAME') {
    bigFileBotBtn.href = `https://t.me/${username}`;
  } else {
    bigFileBotBtn.removeAttribute('href');
    bigFileBotBtn.setAttribute('aria-disabled', 'true');
    bigFileBotBtn.classList.add('btn-disabled');
    if (bigFileNote) bigFileNote.textContent = 'Bot not configured yet — set BOT_USERNAME in config.js.';
  }
})();

loadHistory();
setInterval(loadHistory, 10000);
