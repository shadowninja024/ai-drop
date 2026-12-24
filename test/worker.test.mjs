// Tests for the ai-drop-telegram Worker.
// Run: npm test   (node --test, no dependencies)
//
// The integration test drives the real Worker code with a fake D1 database
// and a mocked Telegram Bot API (global fetch), covering:
// init -> parts -> complete -> download (bytes match) -> Range -> expiry
// cleanup deleting Telegram messages, plus PIN, delete-key and idempotent
// part retry behaviour.

import test from 'node:test';
import assert from 'node:assert/strict';
import worker, {
  planParts,
  parseRange,
  rangeToParts,
  sha256Hex,
  sanitizeFilename,
  contentDisposition,
  directCaption,
  parseDirectCaption,
  extractBotFileMedia,
  extractEmbedMediaUrl,
  escapeHtml,
  cleanupExpired,
  DEFAULT_PART_SIZE,
} from '../worker/src/index.js';

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

test('planParts splits under the 20MB getFile limit', () => {
  assert.ok(DEFAULT_PART_SIZE < 20_000_000);
  assert.deepEqual(planParts(25, 10), [
    { index: 0, start: 0, end: 10, length: 10 },
    { index: 1, start: 10, end: 20, length: 10 },
    { index: 2, start: 20, end: 25, length: 5 },
  ]);
  assert.equal(planParts(200 * 1024 * 1024).length, 12); // 200 MiB default max
  assert.equal(planParts(19_000_000).length, 1);
  assert.equal(planParts(19_000_001).length, 2);
  assert.throws(() => planParts(0));
});

test('parseRange handles open, closed, suffix and unsatisfiable ranges', () => {
  assert.equal(parseRange(null, 100), null);
  assert.equal(parseRange('bytes=0-1,3-4', 100), null); // multi-range ignored
  assert.deepEqual(parseRange('bytes=10-19', 100), { start: 10, end: 19 });
  assert.deepEqual(parseRange('bytes=90-', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=0-9999', 100), { start: 0, end: 99 });
  assert.equal(parseRange('bytes=100-', 100), 'unsatisfiable');
  assert.equal(parseRange('bytes=50-40', 100), 'unsatisfiable');
});

test('rangeToParts maps a range across part boundaries', () => {
  assert.deepEqual(rangeToParts(8, 21, 10, 3), [
    { index: 0, skip: 8, take: 2 },
    { index: 1, skip: 0, take: 10 },
    { index: 2, skip: 0, take: 2 },
  ]);
  assert.deepEqual(rangeToParts(0, 24, 10, 3), [
    { index: 0, skip: 0, take: 10 },
    { index: 1, skip: 0, take: 10 },
    { index: 2, skip: 0, take: 5 },
  ]);
});

test('sha256Hex matches the known vector and never echoes the token', async () => {
  assert.equal(
    await sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
});

test('sanitizeFilename and contentDisposition are header-safe', () => {
  assert.equal(sanitizeFilename('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeFilename('a/b\\c.txt'), 'c.txt');
  assert.equal(sanitizeFilename(''), 'file.bin');
  assert.equal(sanitizeFilename('evil"\r\nSet-Cookie: x.pdf'), 'evilSet-Cookie: x.pdf');
  const cd = contentDisposition('résumé "final".pdf');
  assert.ok(!cd.includes('\r') && !cd.includes('\n'));
  assert.ok(cd.startsWith('attachment; filename="'));
  assert.ok(cd.includes("filename*=UTF-8''"));
});

// ---------------------------------------------------------------------------
// Fake D1 + mocked Telegram
// ---------------------------------------------------------------------------

function makeFakeDb() {
  const files = new Map();
  const botFiles = new Map(); // id -> bot_files row
  const parts = new Map(); // `${file_id}:${idx}` -> row
  const key = (fid, idx) => `${fid}:${idx}`;

  function statement(sql) {
    const norm = sql.replace(/\s+/g, ' ').trim();
    let args = [];
    const stmt = {
      bind(...a) { args = a; return stmt; },
      async first() {
        if (norm.startsWith('SELECT * FROM files WHERE id = ?')) return files.get(args[0]) ?? null;
        if (norm.startsWith('SELECT * FROM files WHERE token_hash = ?')) {
          return [...files.values()].find((f) => f.token_hash === args[0]) ?? null;
        }
        if (norm.startsWith('SELECT * FROM parts WHERE file_id = ? AND idx = ?')) {
          return parts.get(key(args[0], args[1])) ?? null;
        }
        if (norm.startsWith('SELECT * FROM bot_files WHERE source_chat_id = ?')) {
          return [...botFiles.values()].find(
            (r) => r.source_chat_id === args[0] && r.source_message_id === args[1],
          ) ?? null;
        }
        if (norm.startsWith('SELECT * FROM bot_files WHERE token_hash = ?')) {
          return [...botFiles.values()].find((r) => r.token_hash === args[0]) ?? null;
        }
        if (norm.startsWith('SELECT * FROM bot_files WHERE id = ?')) {
          return botFiles.get(args[0]) ?? null;
        }
        throw new Error(`fake D1: unhandled first(): ${norm}`);
      },
      async all() {
        if (norm.startsWith('SELECT idx, size FROM parts')) {
          const rows = [...parts.values()].filter((p) => p.file_id === args[0])
            .sort((a, b) => a.idx - b.idx).map(({ idx, size }) => ({ idx, size }));
          return { results: rows };
        }
        if (norm.startsWith('SELECT * FROM parts WHERE file_id = ?')) {
          const rows = [...parts.values()].filter((p) => p.file_id === args[0])
            .sort((a, b) => a.idx - b.idx);
          return { results: rows };
        }
        if (norm.startsWith('SELECT * FROM bot_files WHERE status')) {
          const [now, limit] = args;
          const rows = [...botFiles.values()]
            .filter((r) => r.status === 'ready' && r.expires_at <= now)
            .sort((a, b) => a.expires_at - b.expires_at)
            .slice(0, limit);
          return { results: rows };
        }
        if (norm.startsWith('SELECT * FROM files WHERE (status')) {
          const [now, cutoff, limit] = args;
          const rows = [...files.values()]
            .filter((f) => (f.status === 'ready' && f.expires_at <= now) ||
                           (f.status === 'uploading' && f.created_at < cutoff))
            .sort((a, b) => a.created_at - b.created_at)
            .slice(0, limit);
          return { results: rows };
        }
        throw new Error(`fake D1: unhandled all(): ${norm}`);
      },
      async run() {
        if (norm.startsWith('INSERT INTO files')) {
          const [id, upload_key_hash, filename, content_type, size, part_size, part_count, ttl_seconds, created_at] = args;
          files.set(id, {
            id, token_hash: null, upload_key_hash, delete_key_hash: null, filename, content_type,
            size, part_size, part_count, ttl_seconds, status: 'uploading',
            created_at, expires_at: null, completed_at: null,
          });
          return { success: true };
        }
        if (norm.startsWith('INSERT INTO parts')) {
          const [file_id, idx, message_id, telegram_file_id, size] = args;
          parts.set(key(file_id, idx), { file_id, idx, message_id, telegram_file_id, size });
          return { success: true };
        }
        if (norm.startsWith('UPDATE files SET')) {
          const [token_hash, delete_key_hash, expires_at, completed_at, id] = args;
          Object.assign(files.get(id), { status: 'ready', token_hash, delete_key_hash, expires_at, completed_at });
          return { success: true };
        }
        if (norm.startsWith('DELETE FROM parts')) {
          for (const k of [...parts.keys()]) if (parts.get(k).file_id === args[0]) parts.delete(k);
          return { success: true };
        }
        if (norm.startsWith('DELETE FROM files')) {
          files.delete(args[0]);
          return { success: true };
        }
        if (norm.startsWith('INSERT INTO bot_files')) {
          const [id, token_hash, file_id, file_unique_id, kind, filename, mime, size,
            channel_message_id, source_chat_id, source_message_id, uploader_id,
            expires_at, created_at] = args;
          botFiles.set(id, {
            id, token_hash, file_id, file_unique_id, kind, filename, mime, size,
            channel_message_id, source_chat_id, source_message_id, uploader_id,
            expires_at, created_at, downloads: 0, status: 'ready',
          });
          return { success: true };
        }
        if (norm.startsWith('UPDATE bot_files SET downloads')) {
          botFiles.get(args[0]).downloads++;
          return { success: true };
        }
        if (norm.startsWith('UPDATE bot_files SET expires_at')) {
          botFiles.get(args[1]).expires_at = args[0];
          return { success: true };
        }
        if (norm.startsWith("UPDATE bot_files SET status = 'expired'")) {
          botFiles.get(args[0]).status = 'expired';
          return { success: true };
        }
        throw new Error(`fake D1: unhandled run(): ${norm}`);
      },
    };
    return stmt;
  }
  return { prepare: statement, _files: files, _parts: parts, _botFiles: botFiles };
}

function makeTelegramMock({ honorRange = true } = {}) {
  const messages = new Map(); // message_id -> {fileId, bytes}
  const byFileId = new Map();
  const deleted = [];
  const calls = []; // {method, payload} for JSON Bot API calls
  let nextMessageId = 1000;
  const state = { messages, byFileId, deleted, calls };

  const fetchMock = async (url, options = {}) => {
    const u = String(url);
    const json = (obj, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

    // JSON Bot API calls (bot-app mode): record and answer plausibly.
    const methodMatch = /\/bot[^/]+\/([A-Za-z]+)$/.exec(u);
    if (methodMatch && typeof options.body === 'string') {
      const method = methodMatch[1];
      const payload = JSON.parse(options.body);
      calls.push({ method, payload });
      if (method === 'sendMessage' || method === 'editMessageText') {
        return json({ ok: true, result: { message_id: nextMessageId++ } });
      }
      if (method === 'forwardMessage') {
        // Real Bot API: returns the full forwarded Message.
        const src = messages.get(payload.message_id);
        if (!src) return json({ ok: false, description: 'Bad Request: message to forward not found' }, 400);
        const messageId = nextMessageId++;
        messages.set(messageId, { ...src });
        return json({ ok: true, result: {
          message_id: messageId,
          caption: src.caption,
          document: { file_id: src.fileId, file_size: src.bytes.length },
        } });
      }
      if (method === 'copyMessage') {
        const messageId = nextMessageId++;
        messages.set(messageId, { fileId: 'copied-file', bytes: new Uint8Array() });
        return json({ ok: true, result: { message_id: messageId } });
      }
      if (method === 'answerCallbackQuery') return json({ ok: true, result: true });
      if (method.startsWith('send') && method !== 'sendDocument') {
        return json({ ok: true, result: { message_id: nextMessageId++ } });
      }
      if (method === 'sendDocument') {
        // Resend by file_id (JSON), as opposed to multipart part upload.
        return json({ ok: true, result: { message_id: nextMessageId++ } });
      }
      // getFile / deleteMessage fall through to their handlers below.
    }

    if (u.endsWith('/sendDocument')) {
      const doc = options.body.get('document');
      const bytes = new Uint8Array(await doc.arrayBuffer());
      const messageId = nextMessageId++;
      const fileId = `file-${messageId}`;
      messages.set(messageId, { fileId, bytes, caption: options.body.get('caption') });
      byFileId.set(fileId, bytes);
      return json({ ok: true, result: { message_id: messageId, document: { file_id: fileId } } });
    }
    if (u.endsWith('/getFile')) {
      const { file_id } = JSON.parse(options.body);
      if (!byFileId.has(file_id)) return json({ ok: false, description: 'Bad Request: invalid file_id' }, 400);
      return json({ ok: true, result: { file_path: `documents/${file_id}.bin` } });
    }
    if (u.endsWith('/deleteMessage')) {
      const { message_id } = JSON.parse(options.body);
      if (!messages.has(message_id)) {
        return json({ ok: false, description: 'Bad Request: message to delete not found' }, 400);
      }
      messages.delete(message_id);
      deleted.push(message_id);
      return json({ ok: true, result: true });
    }
    const fileMatch = /\/file\/bot[^/]+\/documents\/(file-\d+)\.bin$/.exec(u);
    if (fileMatch) {
      const bytes = byFileId.get(fileMatch[1]);
      const range = options.headers?.Range;
      if (range && honorRange) {
        const m = /^bytes=(\d+)-(\d+)$/.exec(range);
        const slice = bytes.subarray(Number(m[1]), Number(m[2]) + 1);
        return new Response(slice, { status: 206 });
      }
      return new Response(bytes, { status: 200 });
    }
    throw new Error(`telegram mock: unexpected URL ${u}`);
  };
  return { fetchMock, state };
}

function makeEnv(db, extra = {}) {
  return {
    DB: db,
    BOT_TOKEN: 'test-token-not-real',
    CHAT_ID: '-1001234567890',
    PART_SIZE_BYTES: '10', // tiny parts so tests exercise chunking
    MAX_FILE_BYTES: '1000',
    ALLOWED_ORIGINS: 'https://example.github.io',
    ...extra,
  };
}

const req = (path, options = {}) => new Request(`https://worker.example${path}`, options);

// ---------------------------------------------------------------------------
// Integration tests
// ---------------------------------------------------------------------------

test('full flow: init -> parts -> complete -> download -> range -> expiry cleanup', async () => {
  const db = makeFakeDb();
  const tg = makeTelegramMock({ honorRange: false }); // upstream ignores Range: Worker must slice
  const originalFetch = globalThis.fetch;
  globalThis.fetch = tg.fetchMock;
  try {
    const env = makeEnv(db);
    const payload = new TextEncoder().encode('0123456789ABCDEFGHIJ12345'); // 25 bytes -> 3 parts

    // Init
    let res = await worker.fetch(req('/api/uploads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://example.github.io' },
      body: JSON.stringify({ filename: 'hello.txt', size: payload.length, contentType: 'text/plain', ttlSeconds: 3600 }),
    }), env);
    assert.equal(res.status, 201);
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://example.github.io');
    const init = await res.json();
    assert.equal(init.partCount, 3);
    assert.equal(init.partSize, 10);

    // Wrong upload key is rejected
    res = await worker.fetch(req(`/api/uploads/${init.uploadId}/parts/0`, {
      method: 'PUT', headers: { 'X-Upload-Key': 'wrong' }, body: payload.subarray(0, 10),
    }), env);
    assert.equal(res.status, 403);

    // Upload parts out of order, then re-upload part 1 (idempotent retry
    // must delete the first copy's Telegram message, not orphan it).
    for (const i of [2, 0, 1, 1]) {
      res = await worker.fetch(req(`/api/uploads/${init.uploadId}/parts/${i}`, {
        method: 'PUT',
        headers: { 'X-Upload-Key': init.uploadKey },
        body: payload.subarray(i * 10, Math.min(payload.length, (i + 1) * 10)),
      }), env);
      assert.equal(res.status, 200, `part ${i}`);
    }
    assert.equal(tg.state.messages.size, 3, 'retry replaced, not duplicated');
    assert.equal(tg.state.deleted.length, 1, 'old copy of retried part was deleted');

    // Complete
    res = await worker.fetch(req(`/api/uploads/${init.uploadId}/complete`, {
      method: 'POST', headers: { 'X-Upload-Key': init.uploadKey },
    }), env);
    assert.equal(res.status, 200);
    const done = await res.json();
    assert.match(done.url, /^https:\/\/worker\.example\/f\/[A-Za-z0-9_-]{43}\/hello\.txt$/);
    assert.ok(done.deleteKey);
    const token = new URL(done.url).pathname.split('/')[2];
    // Token itself is not in the database, only its hash.
    const row = [...db._files.values()][0];
    assert.equal(row.token_hash, await sha256Hex(token));
    assert.notEqual(row.token_hash, token);

    // Download: bytes must match exactly.
    res = await worker.fetch(req(`/f/${token}/hello.txt`), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Content-Length'), '25');
    assert.match(res.headers.get('Content-Disposition'), /attachment; filename="hello\.txt"/);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), payload);

    // HEAD: headers only.
    res = await worker.fetch(req(`/f/${token}/hello.txt`, { method: 'HEAD' }), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Content-Length'), '25');
    assert.equal(await res.text(), '');

    // Range across part boundaries (upstream ignores Range -> Worker slices).
    res = await worker.fetch(req(`/f/${token}/hello.txt`, { headers: { Range: 'bytes=8-21' } }), env);
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('Content-Range'), 'bytes 8-21/25');
    assert.equal(await res.text(), '89ABCDEFGHIJ12');

    // Unsatisfiable range.
    res = await worker.fetch(req(`/f/${token}/hello.txt`, { headers: { Range: 'bytes=99-' } }), env);
    assert.equal(res.status, 416);

    // Expire it: link returns 410 immediately, cron deletes the messages.
    row.expires_at = Math.floor(Date.now() / 1000) - 1;
    res = await worker.fetch(req(`/f/${token}/hello.txt`), env);
    assert.equal(res.status, 410);
    const summary = await cleanupExpired(env);
    assert.equal(summary.removed, 1);
    assert.equal(tg.state.messages.size, 0, 'all part messages deleted from channel');
    assert.equal(db._files.size, 0);
    assert.equal(db._parts.size, 0);
    res = await worker.fetch(req(`/f/${token}/hello.txt`), env);
    assert.equal(res.status, 404);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('PIN gate, validation, delete key, and abandoned-upload cleanup', async () => {
  const db = makeFakeDb();
  const tg = makeTelegramMock();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = tg.fetchMock;
  try {
    const env = makeEnv(db, { UPLOAD_PIN: '1234' });

    // No PIN -> 401 pin_required
    let res = await worker.fetch(req('/api/uploads', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'a.bin', size: 5, ttlSeconds: 3600 }),
    }), env);
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error, 'pin_required');

    // Bad TTL / oversize rejected even with PIN
    for (const body of [
      { filename: 'a.bin', size: 5, ttlSeconds: 999 },
      { filename: 'a.bin', size: 1001, ttlSeconds: 3600 },
      { filename: 'a.bin', size: 0, ttlSeconds: 3600 },
    ]) {
      res = await worker.fetch(req('/api/uploads', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Upload-Pin': '1234' },
        body: JSON.stringify(body),
      }), env);
      assert.ok(res.status === 400 || res.status === 413, `expected 4xx, got ${res.status}`);
    }

    // Small file end-to-end, then delete with the delete key.
    res = await worker.fetch(req('/api/uploads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Upload-Pin': '1234' },
      body: JSON.stringify({ filename: 'a.bin', size: 5, ttlSeconds: 86400 }),
    }), env);
    const init = await res.json();
    res = await worker.fetch(req(`/api/uploads/${init.uploadId}/parts/0`, {
      method: 'PUT', headers: { 'X-Upload-Key': init.uploadKey }, body: new Uint8Array([1, 2, 3, 4, 5]),
    }), env);
    assert.equal(res.status, 200);
    res = await worker.fetch(req(`/api/uploads/${init.uploadId}/complete`, {
      method: 'POST', headers: { 'X-Upload-Key': init.uploadKey },
    }), env);
    const done = await res.json();
    const token = new URL(done.url).pathname.split('/')[2];

    // Wrong delete key -> 403, file still there.
    res = await worker.fetch(req(`/api/files/${token}`, {
      method: 'DELETE', headers: { 'X-Delete-Key': 'nope' },
    }), env);
    assert.equal(res.status, 403);
    assert.equal(tg.state.messages.size, 1);

    // Right delete key -> messages and rows gone.
    res = await worker.fetch(req(`/api/files/${token}`, {
      method: 'DELETE', headers: { 'X-Delete-Key': done.deleteKey },
    }), env);
    assert.equal(res.status, 200);
    assert.equal(tg.state.messages.size, 0);
    assert.equal(db._files.size, 0);

    // Abandoned upload (init + one part, never completed, >1h old) is
    // cleaned by cron including its part message.
    res = await worker.fetch(req('/api/uploads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Upload-Pin': '1234' },
      body: JSON.stringify({ filename: 'b.bin', size: 15, ttlSeconds: 3600 }),
    }), env);
    const init2 = await res.json();
    await worker.fetch(req(`/api/uploads/${init2.uploadId}/parts/0`, {
      method: 'PUT', headers: { 'X-Upload-Key': init2.uploadKey }, body: new Uint8Array(10),
    }), env);
    assert.equal(tg.state.messages.size, 1);
    // Not yet stale: cron leaves it alone.
    let summary = await cleanupExpired(env);
    assert.equal(summary.removed, 0);
    // Age it past 1 hour: cron removes it.
    [...db._files.values()][0].created_at -= 3601;
    summary = await cleanupExpired(env);
    assert.equal(summary.removed, 1);
    assert.equal(tg.state.messages.size, 0);
    assert.equal(db._files.size, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('directCaption round-trips and rejects foreign captions', () => {
  const id = '123e4567-e89b-12d3-a456-426614174000';
  assert.equal(directCaption(id, 2, 5), `aidrop:v1:${id}:2:5`);
  assert.deepEqual(parseDirectCaption(directCaption(id, 2, 5)), { uploadId: id, index: 2, partCount: 5 });
  assert.equal(parseDirectCaption('ai-drop something part 1/2'), null);
  assert.equal(parseDirectCaption(`aidrop:v1:${id}:x:5`), null);
  assert.equal(parseDirectCaption(undefined), null);
});

test('direct-upload lease is PIN-gated and refused by default without a PIN', async () => {
  const db = makeFakeDb();
  const lease = (env, pin) => worker.fetch(req('/api/direct-upload/lease', {
    method: 'POST',
    headers: { ...(pin ? { 'X-Upload-Pin': pin } : {}) },
  }), env);

  // No PIN configured, no explicit public opt-in -> refused, no token leak.
  let res = await lease(makeEnv(db));
  assert.equal(res.status, 403);
  let body = await res.json();
  assert.equal(body.error, 'direct_upload_disabled');
  assert.ok(!JSON.stringify(body).includes('test-token-not-real'));

  // Explicit public opt-in allows the lease (operator's deliberate choice).
  res = await lease(makeEnv(db, { ALLOW_PUBLIC_DIRECT_UPLOAD: 'true' }));
  assert.equal(res.status, 200);
  body = await res.json();
  assert.equal(body.botToken, 'test-token-not-real');
  assert.equal(body.chatId, '-1001234567890');
  assert.equal(body.partSize, 10);

  // PIN configured: missing/wrong PIN refused, correct PIN leases.
  const env = makeEnv(db, { UPLOAD_PIN: '1234' });
  res = await lease(env);
  assert.equal(res.status, 401);
  res = await lease(env, '9999');
  assert.equal(res.status, 401);
  assert.ok(!(await res.text()).includes('test-token-not-real'));
  res = await lease(env, '1234');
  assert.equal(res.status, 200);
  body = await res.json();
  assert.equal(body.botToken, 'test-token-not-real');
  // No TG_API_ID/HASH configured: no MTProto fields, Bot API path only.
  assert.equal(body.apiId, undefined);
  assert.equal(body.apiHash, undefined);
  assert.equal(body.channelUsername, undefined);

  // MTProto configured: apiId/apiHash/channelUsername leased, PIN-gated.
  const mtEnv = makeEnv(db, {
    UPLOAD_PIN: '1234', TG_API_ID: '1234567', TG_API_HASH: 'test-hash-not-real',
    CHANNEL_USERNAME: 'secretchannelname',
  });
  res = await lease(mtEnv);
  assert.equal(res.status, 401);
  assert.ok(!(await res.text()).includes('test-hash-not-real'));
  res = await lease(mtEnv, '9999');
  assert.equal(res.status, 401);
  res = await lease(mtEnv, '1234');
  assert.equal(res.status, 200);
  body = await res.json();
  assert.equal(body.apiId, 1234567);
  assert.equal(body.apiHash, 'test-hash-not-real');
  assert.equal(body.channelUsername, 'secretchannelname');

  // Health flags MTProto availability without exposing any values.
  res = await worker.fetch(req('/api/health'), mtEnv);
  body = await res.json();
  assert.equal(body.mtprotoUpload, true);
  assert.ok(!JSON.stringify(body).includes('test-hash-not-real'));
  assert.ok(!JSON.stringify(body).includes('secretchannelname'));
  res = await worker.fetch(req('/api/health'), env);
  assert.equal((await res.json()).mtprotoUpload, false);
});

test('webhook registers direct parts, validates, dedupes; status + complete work', async () => {
  const db = makeFakeDb();
  const tg = makeTelegramMock();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = tg.fetchMock;
  try {
    const env = makeEnv(db, { UPLOAD_PIN: '1234', WEBHOOK_SECRET: 'whsec-test' });
    const payload = new TextEncoder().encode('0123456789ABCDEFGHIJ12345'); // 25 bytes -> 3 parts

    let res = await worker.fetch(req('/api/uploads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Upload-Pin': '1234' },
      body: JSON.stringify({ filename: 'direct.txt', size: payload.length, contentType: 'text/plain', ttlSeconds: 3600 }),
    }), env);
    assert.equal(res.status, 201);
    const init = await res.json();

    const webhook = (update, secret = 'whsec-test') => worker.fetch(req('/telegram/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': secret },
      body: JSON.stringify(update),
    }), env);
    // Simulate a browser-direct part landing in the channel: seed the mock
    // Telegram store, then deliver the channel_post update Telegram would send.
    const directPart = (index, messageId) => {
      const bytes = payload.subarray(index * 10, Math.min(payload.length, (index + 1) * 10));
      const fileId = `file-${messageId}`;
      tg.state.messages.set(messageId, { fileId, bytes });
      tg.state.byFileId.set(fileId, bytes);
      return {
        update_id: messageId,
        channel_post: {
          message_id: messageId,
          chat: { id: -1001234567890 },
          caption: directCaption(init.uploadId, index, init.partCount),
          document: { file_id: fileId, file_size: bytes.length },
        },
      };
    };

    // Wrong webhook secret -> 403, nothing registered.
    res = await webhook(directPart(0, 2001), 'wrong-secret');
    assert.equal(res.status, 403);
    assert.equal(db._parts.size, 0);

    // Validation failures are ignored (200, no registration):
    // wrong chat, wrong file_size, unknown upload, unrelated update.
    const wrongChat = directPart(0, 2002);
    wrongChat.channel_post.chat.id = -1009999999999;
    res = await webhook(wrongChat);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ignored, 'wrong_chat');

    const wrongSize = directPart(0, 2003);
    wrongSize.channel_post.document.file_size = 999;
    res = await webhook(wrongSize);
    assert.equal((await res.json()).ignored, 'wrong_size');
    assert.ok(tg.state.deleted.includes(2003), 'unusable part message deleted, not orphaned');

    const unknown = directPart(0, 2004);
    unknown.channel_post.caption = directCaption('123e4567-e89b-12d3-a456-426614174000', 0, 3);
    res = await webhook(unknown);
    assert.equal((await res.json()).ignored, 'unknown_upload');
    assert.ok(!tg.state.deleted.includes(2004), 'unattributable messages are never deleted');

    res = await webhook({ update_id: 1, channel_post: { message_id: 7, chat: { id: -1001234567890 }, text: 'hi' } });
    assert.equal((await res.json()).ignored, 'not_a_part');
    assert.equal(db._parts.size, 0);

    // Status before any part: all missing; wrong upload key -> 403.
    res = await worker.fetch(req(`/api/uploads/${init.uploadId}/status`, {
      headers: { 'X-Upload-Key': 'wrong' },
    }), env);
    assert.equal(res.status, 403);
    res = await worker.fetch(req(`/api/files/${init.uploadId}/status`, {
      headers: { 'X-Upload-Key': init.uploadKey },
    }), env);
    assert.equal(res.status, 200);
    let status = await res.json();
    assert.deepEqual(status.received, []);
    assert.deepEqual(status.missing, [0, 1, 2]);
    assert.equal(status.complete, false);

    // Complete must refuse until every direct part is registered.
    res = await worker.fetch(req(`/api/uploads/${init.uploadId}/complete`, {
      method: 'POST', headers: { 'X-Upload-Key': init.uploadKey },
    }), env);
    assert.equal(res.status, 400);
    assert.deepEqual((await res.json()).missing, [0, 1, 2]);

    // Register parts 0 and 2 via webhook.
    for (const [index, mid] of [[0, 2010], [2, 2012]]) {
      res = await webhook(directPart(index, mid));
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.registered, true);
      assert.equal(body.index, index);
    }

    // Duplicate of part 0 with a different message_id: first copy kept,
    // duplicate message deleted. Same message again: harmless no-op.
    res = await webhook(directPart(0, 2020));
    assert.equal((await res.json()).duplicate, true);
    assert.ok(tg.state.deleted.includes(2020), 'duplicate part message deleted');
    assert.equal(db._parts.get(`${init.uploadId}:0`).message_id, 2010, 'first copy kept');
    res = await webhook(directPart(0, 2010));
    assert.equal((await res.json()).duplicate, false);
    assert.ok(!tg.state.deleted.includes(2010));

    // Status now shows only part 1 missing.
    res = await worker.fetch(req(`/api/uploads/${init.uploadId}/status`, {
      headers: { 'X-Upload-Key': init.uploadKey },
    }), env);
    status = await res.json();
    assert.deepEqual(status.received, [0, 2]);
    assert.deepEqual(status.missing, [1]);

    // Final part via `message` update shape also works, then complete +
    // download reassembles the direct-uploaded parts byte-for-byte.
    const last = directPart(1, 2011);
    last.message = last.channel_post;
    delete last.channel_post;
    res = await webhook(last);
    assert.equal((await res.json()).registered, true);

    res = await worker.fetch(req(`/api/uploads/${init.uploadId}/complete`, {
      method: 'POST', headers: { 'X-Upload-Key': init.uploadKey },
    }), env);
    assert.equal(res.status, 200);
    const done = await res.json();
    const token = new URL(done.url).pathname.split('/')[2];
    res = await worker.fetch(req(`/f/${token}/direct.txt`), env);
    assert.equal(res.status, 200);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), payload);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('extractBotFileMedia picks kind, largest photo, and escapeHtml escapes', () => {
  const photo = extractBotFileMedia({
    photo: [
      { file_id: 'small', file_size: 100 },
      { file_id: 'large', file_size: 5000, file_unique_id: 'u1' },
    ],
  });
  assert.equal(photo.kind, 'photo');
  assert.equal(photo.fileId, 'large');
  assert.equal(photo.filename, 'photo.jpg');
  // Animation wins over a document field on the same message (type kept).
  const anim = extractBotFileMedia({
    animation: { file_id: 'anim', file_size: 10 },
    document: { file_id: 'doc', file_size: 10 },
  });
  assert.equal(anim.kind, 'animation');
  assert.equal(extractBotFileMedia({ text: 'hi' }), null);
  assert.equal(escapeHtml('<a href="x">&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
});

test('bot-app: unauthorized rejected, authorized 2GB upload, landing, /start delivery, expiry buttons', async () => {
  const db = makeFakeDb();
  const tg = makeTelegramMock();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = tg.fetchMock;
  try {
    const env = makeEnv(db, {
      WEBHOOK_SECRET: 'whsec-test',
      ALLOWED_UPLOADER_IDS: '111',
      BOT_USERNAME: 'ai_drop_bot',
      CHANNEL_USERNAME: 'aidropstorage',
      PUBLIC_BASE_URL: 'https://worker.example',
      BOT_FILE_TTL_SECONDS: '86400',
    });
    const webhook = (update) => worker.fetch(req('/telegram/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': 'whsec-test' },
      body: JSON.stringify(update),
    }), env);
    const privateMsg = (fromId, extra) => ({
      update_id: Math.floor(Math.random() * 1e9),
      message: {
        message_id: extra.message_id ?? 500,
        chat: { id: fromId, type: 'private' },
        from: { id: fromId },
        ...extra,
      },
    });
    const bigDoc = {
      document: {
        file_id: 'big-file-id',
        file_unique_id: 'big-unique',
        file_name: 'big <script>.zip',
        mime_type: 'application/zip',
        file_size: 1_500_000_000, // 1.5 GB: only possible via bot-app file_id
      },
    };
    const callsTo = (method) => tg.state.calls.filter((c) => c.method === method);

    // Unauthorized uploader: rejected with their ID, nothing stored/copied.
    let res = await webhook(privateMsg(999, { message_id: 501, ...bigDoc }));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ignored, 'unauthorized_uploader');
    assert.equal(db._botFiles.size, 0);
    assert.equal(callsTo('copyMessage').length, 0);
    assert.match(callsTo('sendMessage').at(-1).payload.text, /Your Telegram ID is 999/);

    // /myid helps setup.
    res = await webhook(privateMsg(111, { message_id: 502, text: '/myid' }));
    assert.equal((await res.json()).command, 'myid');
    assert.match(callsTo('sendMessage').at(-1).payload.text, /Your Telegram ID is 111/);

    // Authorized upload: copied to channel, row stored, link + buttons replied.
    res = await webhook(privateMsg(111, { message_id: 503, ...bigDoc }));
    assert.equal(res.status, 200);
    const uploadResult = await res.json();
    assert.equal(uploadResult.botFile, true);
    assert.equal(db._botFiles.size, 1);
    const row = [...db._botFiles.values()][0];
    assert.equal(row.kind, 'document');
    assert.equal(row.size, 1_500_000_000);
    assert.equal(row.uploader_id, 111);
    assert.ok(row.channel_message_id > 0);
    const copyCall = callsTo('copyMessage').at(-1).payload;
    assert.equal(copyCall.chat_id, env.CHAT_ID);
    assert.equal(copyCall.from_chat_id, 111);
    assert.equal(copyCall.message_id, 503);

    const reply = callsTo('sendMessage').at(-1).payload;
    const tokenMatch = /https:\/\/worker\.example\/s\/([A-Za-z0-9_-]+)/.exec(reply.text);
    assert.ok(tokenMatch, 'reply contains landing link');
    const token = tokenMatch[1];
    assert.equal(row.token_hash, await sha256Hex(token), 'only token hash stored');
    assert.ok(!reply.text.includes('aidropstorage'), 'channel username never shown, even to uploader');
    assert.ok(!reply.text.includes('t.me/'), 'no t.me channel/message link in reply');
    const buttons = reply.reply_markup.inline_keyboard[0];
    assert.deepEqual(buttons.map((b) => b.text), ['1h', '6h', '24h', '7d']);
    assert.equal(buttons[0].callback_data, `exp:${row.id}:3600`);

    // Duplicate webhook delivery of same source message: no second copy.
    res = await webhook(privateMsg(111, { message_id: 503, ...bigDoc }));
    assert.equal((await res.json()).ignored, 'duplicate_bot_file');
    assert.equal(callsTo('copyMessage').length, 1);
    assert.equal(db._botFiles.size, 1);

    // Landing page: proxy Download (primary) + Telegram delivery buttons,
    // honest labels, escaped filename, and NO channel link anywhere.
    res = await worker.fetch(req(`/s/${token}`), env);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes(`href="/s/${token}/download"`), 'proxy download button');
    assert.match(html, />DOWNLOAD</);
    assert.match(html, /no Telegram account/);
    assert.ok(html.includes(`https://t.me/ai_drop_bot?start=${token}`));
    assert.match(html, /Needs a Telegram account/);
    assert.ok(!html.includes('aidropstorage'), 'channel username never in landing HTML');
    assert.ok(!html.includes('OPEN CHANNEL POST'), 'channel post button removed');
    assert.ok(html.includes('big &lt;script&gt;.zip'), 'filename HTML-escaped');
    assert.ok(!html.includes('<h1>big <script>'));

    // Expiry button from a stranger is refused; from uploader it applies.
    const before = row.expires_at;
    res = await webhook({
      update_id: 1,
      callback_query: {
        id: 'cb1', from: { id: 999 }, data: `exp:${row.id}:3600`,
        message: { message_id: 600, chat: { id: 999, type: 'private' }, text: reply.text },
      },
    });
    assert.equal((await res.json()).ignored, 'not_uploader');
    assert.equal(row.expires_at, before);

    res = await webhook({
      update_id: 2,
      callback_query: {
        id: 'cb2', from: { id: 111 }, data: `exp:${row.id}:3600`,
        message: { message_id: 601, chat: { id: 111, type: 'private' }, text: reply.text },
      },
    });
    const cbResult = await res.json();
    assert.equal(cbResult.expiryUpdated, true);
    assert.ok(Math.abs(row.expires_at - (Math.floor(Date.now() / 1000) + 3600)) <= 2);
    assert.ok(callsTo('answerCallbackQuery').length >= 2);
    assert.ok(callsTo('editMessageText').length >= 1);

    // Downloader /start <token>: file resent by file_id, count increments.
    res = await webhook(privateMsg(222, { message_id: 700, text: `/start ${token}` }));
    assert.equal((await res.json()).delivered, true);
    const delivery = callsTo('sendDocument').at(-1).payload;
    assert.equal(delivery.chat_id, 222);
    assert.equal(delivery.document, 'big-file-id');
    assert.equal(row.downloads, 1);

    // Plain /start: instructions, no delivery.
    res = await webhook(privateMsg(222, { message_id: 701, text: '/start' }));
    assert.equal((await res.json()).start, 'instructions');
    assert.match(callsTo('sendMessage').at(-1).payload.text, /up to 2 GB/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('bot-app: expired token refused on /start and landing; cron deletes channel copy', async () => {
  const db = makeFakeDb();
  const tg = makeTelegramMock();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = tg.fetchMock;
  try {
    const env = makeEnv(db, {
      ALLOWED_UPLOADER_IDS: '111',
      BOT_USERNAME: 'ai_drop_bot',
      // No CHANNEL_USERNAME: proxy download unconfigured (501), bot delivery only.
    });
    const webhook = (update) => worker.fetch(req('/telegram/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(update),
    }), env);

    let res = await webhook({
      update_id: 1,
      message: {
        message_id: 800,
        chat: { id: 111, type: 'private' },
        from: { id: 111 },
        video: { file_id: 'vid-1', file_unique_id: 'v1', file_name: 'movie.mkv', mime_type: 'video/x-matroska', file_size: 1_900_000_000 },
      },
    });
    assert.equal((await res.json()).botFile, true);
    const row = [...db._botFiles.values()][0];
    assert.equal(row.kind, 'video');
    const reply = tg.state.calls.filter((c) => c.method === 'sendMessage').at(-1).payload;
    const token = /\/s\/([A-Za-z0-9_-]+)/.exec(reply.text)[1];
    assert.ok(!reply.text.includes('t.me/'), 'no channel link in reply');

    // Landing: proxy Download + Telegram buttons, never a channel link.
    res = await worker.fetch(req(`/s/${token}`), env);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes(`href="/s/${token}/download"`));
    assert.ok(html.includes('GET FILE IN TELEGRAM'));
    assert.ok(!html.includes('OPEN CHANNEL POST'));

    // Missing token landing -> 404.
    res = await worker.fetch(req('/s/doesnotexist'), env);
    assert.equal(res.status, 404);

    // Expire it: landing 410 and /start refused immediately, before cron.
    row.expires_at = Math.floor(Date.now() / 1000) - 1;
    res = await worker.fetch(req(`/s/${token}`), env);
    assert.equal(res.status, 410);
    const sendsBefore = tg.state.calls.filter((c) => c.method === 'sendVideo').length;
    res = await webhook({
      update_id: 2,
      message: {
        message_id: 801,
        chat: { id: 222, type: 'private' },
        from: { id: 222 },
        text: `/start ${token}`,
      },
    });
    assert.equal((await res.json()).delivered, false);
    assert.equal(tg.state.calls.filter((c) => c.method === 'sendVideo').length, sendsBefore);
    assert.equal(row.downloads, 0);

    // Cron deletes the channel copy and marks the row expired.
    assert.ok(tg.state.messages.has(row.channel_message_id));
    const summary = await cleanupExpired(env);
    assert.equal(summary.botFilesRemoved, 1);
    assert.ok(tg.state.deleted.includes(row.channel_message_id));
    assert.ok(!tg.state.messages.has(row.channel_message_id));
    assert.equal(row.status, 'expired');
    // Source-message deletion was attempted too (best effort).
    assert.ok(tg.state.calls.some(
      (c) => c.method === 'deleteMessage' && c.payload.chat_id === 111 && c.payload.message_id === 800,
    ));
    // Landing still answers 410 (row kept), not 404.
    res = await worker.fetch(req(`/s/${token}`), env);
    assert.equal(res.status, 410);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('extractEmbedMediaUrl prefers video, decodes entities, rejects non-telesco hosts', () => {
  const video = 'https://cdn4.telesco.pe/file/vid123?token=abc&amp;exp=999';
  const photo = 'https://cdn1.telesco.pe/file/photo9?token=xyz';
  const html = `<div style="background-image:url('${photo}')"></div>` +
    `<video src="${video}" poster="${photo}"></video>`;
  assert.equal(extractEmbedMediaUrl(html), 'https://cdn4.telesco.pe/file/vid123?token=abc&exp=999');

  const audioOnly = `<audio src="https://cdn2.telesco.pe/file/voice1?token=t"></audio>` +
    `<img src="${photo}">`;
  assert.equal(extractEmbedMediaUrl(audioOnly), 'https://cdn2.telesco.pe/file/voice1?token=t');

  const photoOnly = `<div class="tgme_widget_message_photo_wrap" style="background-image:url('${photo}')"></div>`;
  assert.equal(extractEmbedMediaUrl(photoOnly), photo);

  // Document embed: no preview media URL at all.
  assert.equal(
    extractEmbedMediaUrl('<div class="tgme_widget_message_document">big.zip 1.5 GB</div>'),
    null,
  );
  // SSRF guard: lookalike hosts and plain http are never accepted.
  assert.equal(extractEmbedMediaUrl('<video src="https://cdn4.telesco.pe.evil.example/file/x"></video>'), null);
  assert.equal(extractEmbedMediaUrl('<video src="http://cdn4.telesco.pe/file/x"></video>'), null);
  assert.equal(extractEmbedMediaUrl(''), null);
  assert.equal(extractEmbedMediaUrl(null), null);
  const thumbOnly = '<i class="tgme_widget_message_video_thumb" style="background-image:url(\'https://cdn4.telesco.pe/file/thumb.jpg\')"></i>';
  assert.equal(extractEmbedMediaUrl(thumbOnly, 'video'), null);
  assert.equal(extractEmbedMediaUrl(thumbOnly, 'document'), null);
  assert.match(extractEmbedMediaUrl(thumbOnly, 'photo'), /thumb\.jpg/);
});

test('proxy download: streams CDN bytes, forwards Range, never leaks channel/CDN link', async () => {
  const db = makeFakeDb();
  const tg = makeTelegramMock();
  const cdnBytes = new TextEncoder().encode('0123456789ABCDEFGHIJ'); // 20 bytes
  const embedByMessage = new Map(); // channel_message_id -> embed HTML
  const proxyFetches = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.startsWith('https://t.me/')) {
      proxyFetches.push(u);
      const m = /^https:\/\/t\.me\/aidropstorage\/(\d+)\?embed=1&mode=tme$/.exec(u);
      assert.ok(m, `embed URL shape: ${u}`);
      const html = embedByMessage.get(Number(m[1]));
      if (html === undefined) return new Response('not found', { status: 404 });
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    if (u.startsWith('https://cdn4.telesco.pe/')) {
      proxyFetches.push(u);
      assert.ok(u.includes('token=sekret'), 'entity-decoded CDN token forwarded server-side');
      const range = options.headers?.Range;
      if (options.method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(cdnBytes.length), 'Accept-Ranges': 'bytes' },
        });
      }
      if (range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        const start = Number(m[1]);
        const end = m[2] === '' ? cdnBytes.length - 1 : Math.min(Number(m[2]), cdnBytes.length - 1);
        const slice = cdnBytes.subarray(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Length': String(slice.length),
            'Content-Range': `bytes ${start}-${end}/${cdnBytes.length}`,
            'Accept-Ranges': 'bytes',
          },
        });
      }
      return new Response(cdnBytes, {
        status: 200,
        headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(cdnBytes.length), 'Accept-Ranges': 'bytes' },
      });
    }
    return tg.fetchMock(url, options);
  };
  try {
    const env = makeEnv(db, {
      ALLOWED_UPLOADER_IDS: '111',
      BOT_USERNAME: 'ai_drop_bot',
      CHANNEL_USERNAME: 'aidropstorage',
      PUBLIC_BASE_URL: 'https://worker.example',
    });
    const webhook = (update) => worker.fetch(req('/telegram/webhook', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(update),
    }), env);
    const upload = async (messageId, media) => {
      const res = await webhook({
        update_id: messageId,
        message: {
          message_id: messageId,
          chat: { id: 111, type: 'private' },
          from: { id: 111 },
          ...media,
        },
      });
      assert.equal((await res.json()).botFile, true);
      const row = [...db._botFiles.values()].at(-1);
      const reply = tg.state.calls.filter((c) => c.method === 'sendMessage').at(-1).payload;
      const token = /\/s\/([A-Za-z0-9_-]+)/.exec(reply.text)[1];
      return { row, token };
    };
    const noLeak = (res, bodyText = '') => {
      const headerBlob = [...res.headers.entries()].map(([k, v]) => `${k}: ${v}`).join('\n');
      for (const secret of ['aidropstorage', 'telesco.pe', 't.me/', 'sekret']) {
        assert.ok(!headerBlob.includes(secret), `header leak: ${secret}`);
        assert.ok(!bodyText.includes(secret), `body leak: ${secret}`);
      }
      assert.equal(res.headers.get('Location'), null, 'proxy streams, never redirects');
    };

    // Video file: embed page exposes a CDN URL (with &amp; entity).
    const vid = await upload(900, {
      video: { file_id: 'vid-9', file_unique_id: 'v9', file_name: 'movie.mp4', mime_type: 'video/mp4', file_size: 1_900_000_000 },
    });
    embedByMessage.set(vid.row.channel_message_id,
      '<video src="https://cdn4.telesco.pe/file/vid123?token=sekret&amp;exp=999"></video>');

    // Full download: bytes exact, disposition/type from stored+upstream, counted once.
    let res = await worker.fetch(req(`/s/${vid.token}/download`), env);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('Content-Disposition'), /attachment; filename="movie\.mp4"/);
    assert.equal(res.headers.get('Content-Type'), 'video/mp4');
    assert.equal(res.headers.get('Content-Length'), '20');
    assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
    noLeak(res);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), cdnBytes);
    assert.equal(vid.row.downloads, 1);
    assert.ok(proxyFetches[0].startsWith('https://t.me/aidropstorage/'), 'embed fetched server-side');

    // Range starting mid-file: forwarded, 206 passthrough, NOT counted again.
    res = await worker.fetch(req(`/s/${vid.token}/download`, { headers: { Range: 'bytes=10-14' } }), env);
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('Content-Range'), 'bytes 10-14/20');
    noLeak(res);
    assert.equal(await res.text(), 'ABCDE');
    assert.equal(vid.row.downloads, 1, 'range chunks do not inflate download count');

    // Range from byte 0 counts as a new download.
    res = await worker.fetch(req(`/s/${vid.token}/download`, { headers: { Range: 'bytes=0-4' } }), env);
    assert.equal(res.status, 206);
    assert.equal(await res.text(), '01234');
    assert.equal(vid.row.downloads, 2);

    // HEAD: headers only, not counted.
    res = await worker.fetch(req(`/s/${vid.token}/download`, { method: 'HEAD' }), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Content-Length'), '20');
    assert.equal(await res.text(), '');
    assert.equal(vid.row.downloads, 2);

    // Document file: embed has no media URL -> 422, no leak, points to bot delivery.
    const doc = await upload(901, {
      document: { file_id: 'doc-9', file_unique_id: 'd9', file_name: 'big.zip', mime_type: 'application/zip', file_size: 1_500_000_000 },
    });
    embedByMessage.set(doc.row.channel_message_id,
      '<div class="tgme_widget_message_document">big.zip</div>');
    res = await worker.fetch(req(`/s/${doc.token}/download`), env);
    assert.equal(res.status, 422);
    const docBody = await res.text();
    assert.match(docBody, /Get file in Telegram/);
    noLeak(res, docBody);
    assert.equal(doc.row.downloads, 0);

    // Missing CHANNEL_USERNAME -> clear 501, still no leak.
    const envNoChannel = makeEnv(db, { BOT_USERNAME: 'ai_drop_bot' });
    res = await worker.fetch(req(`/s/${vid.token}/download`), envNoChannel);
    assert.equal(res.status, 501);
    noLeak(res, await res.text());

    // Unknown token -> 404.
    res = await worker.fetch(req('/s/doesnotexist/download'), env);
    assert.equal(res.status, 404);
    noLeak(res, await res.text());

    // Expired token -> 410 immediately AND opportunistic deletion removes
    // the channel copy via ctx.waitUntil (no cron needed).
    vid.row.expires_at = Math.floor(Date.now() / 1000) - 1;
    assert.ok(tg.state.messages.has(vid.row.channel_message_id));
    const pending = [];
    const ctx = { waitUntil: (p) => pending.push(p) };
    res = await worker.fetch(req(`/s/${vid.token}/download`), env, ctx);
    assert.equal(res.status, 410);
    noLeak(res, await res.text());
    assert.equal(pending.length, 1, 'opportunistic deletion scheduled');
    await Promise.all(pending);
    assert.ok(tg.state.deleted.includes(vid.row.channel_message_id), 'channel copy deleted');
    assert.ok(!tg.state.messages.has(vid.row.channel_message_id));
    assert.equal(vid.row.status, 'expired');

    // Landing page for the still-active document: Download + Telegram
    // buttons, channel username nowhere.
    res = await worker.fetch(req(`/s/${doc.token}`), env);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes(`href="/s/${doc.token}/download"`));
    assert.ok(html.includes('GET FILE IN TELEGRAM'));
    assert.ok(!html.includes('aidropstorage'));
    assert.ok(!html.includes('OPEN CHANNEL POST'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('explicit part registration for bot-posted (MTProto) parts', async () => {
  const db = makeFakeDb();
  const tg = makeTelegramMock();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = tg.fetchMock;
  try {
    const env = makeEnv(db);
    let res = await worker.fetch(req('/api/uploads', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'v.mp4', size: 25, ttlSeconds: 3600 }),
    }), env);
    const init = await res.json();
    assert.equal(init.partCount, 3);
    const register = (index, messageId, key = init.uploadKey) => worker.fetch(
      req(`/api/uploads/${init.uploadId}/parts/${index}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Upload-Key': key },
        body: JSON.stringify({ messageId }),
      }), env);
    const seed = (id, caption, size) => {
      const bytes = new Uint8Array(size).fill(7);
      tg.state.messages.set(id, { fileId: `file-${id}`, bytes, caption });
      tg.state.byFileId.set(`file-${id}`, bytes);
    };

    // Bad upload key / bad message id.
    seed(5000, directCaption(init.uploadId, 0, 3), 10);
    assert.equal((await register(0, 5000, 'wrong')).status, 403);
    assert.equal((await register(0, -1)).status, 400);
    assert.ok(tg.state.messages.has(5000), 'rejected auth must not touch the message');

    // Unknown message: forward fails, nothing registered.
    res = await register(0, 9999);
    assert.equal(res.status, 422);
    assert.equal((await res.json()).error, 'message_not_found');
    assert.equal(db._parts.size, 0);

    // Success: verified copy registered, browser-posted original deleted.
    res = await register(0, 5000);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, registered: true, index: 0, duplicate: false });
    assert.ok(!tg.state.messages.has(5000), 'original deleted');
    const row0 = db._parts.get(`${init.uploadId}:0`);
    assert.ok(row0 && tg.state.messages.has(row0.message_id), 'registered copy in channel');
    assert.equal(tg.state.messages.size, 1, 'exactly one copy per part');

    // Idempotent re-register of same (now deleted) message id.
    res = await register(0, 5000);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).duplicate, true);
    assert.equal(db._parts.size, 1);
    assert.equal(tg.state.messages.size, 1);

    // Duplicate post of an already-registered part: both copies removed.
    seed(5001, directCaption(init.uploadId, 0, 3), 10);
    res = await register(0, 5001);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).duplicate, true);
    assert.ok(!tg.state.messages.has(5001));
    assert.equal(tg.state.messages.size, 1, 'first copy kept');

    // Foreign caption (other upload): copy deleted, original preserved.
    seed(5002, directCaption('other-upload-id', 1, 3), 10);
    res = await register(1, 5002);
    assert.equal(res.status, 422);
    assert.ok(tg.state.messages.has(5002), 'foreign original never deleted');
    assert.equal(db._parts.size, 1);

    // Wrong size for this upload: copy and original both deleted.
    seed(5003, directCaption(init.uploadId, 1, 3), 9);
    res = await register(1, 5003);
    assert.equal(res.status, 422);
    assert.equal((await res.json()).error, 'wrong_size');
    assert.ok(!tg.state.messages.has(5003));
    assert.equal(db._parts.size, 1);

    // Caption index mismatch vs route index: both deleted.
    seed(5004, directCaption(init.uploadId, 2, 3), 10);
    res = await register(1, 5004);
    assert.equal(res.status, 422);
    assert.ok(!tg.state.messages.has(5004));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
