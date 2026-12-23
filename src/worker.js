import { DurableObject } from 'cloudflare:workers';

const encoder = new TextEncoder();

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    // HEAD works like GET for pages and files, but not under /api/, where a GET can destroy data
    const method = request.method === 'HEAD' && !path.startsWith('/api/') ? 'GET' : request.method;

    if (method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }

    try {
      let response;
      let match;

      // ===== NOTE API =====
      if (method === 'POST' && path === '/api/note') {
        const { body, error } = await readJson(request);
        if (error) {
          response = error;
        } else if (!isValidCiphertext(body.ciphertext)) {
          response = jsonError('Invalid ciphertext');
        } else {
          const id = randomHex(16);
          response = toResponse(await env.NOTE_STORE.getByName(id).store(id, body.ciphertext, body.ttl_seconds));
          ctx.waitUntil(recordStat(env, 'note'));
        }

      } else if (method === 'GET' && (match = path.match(NOTE_ROUTE))) {
        response = toResponse(await env.NOTE_STORE.getByName(match[1]).retrieve());

      // ===== CHAT API =====
      } else if (method === 'POST' && path === '/api/chat') {
        const { body, error } = await readJson(request);
        if (error) {
          response = error;
        } else if (!isShortString(body.sessionId)) {
          response = jsonError('Invalid session ID');
        } else if (body.ciphertext != null && !isValidCiphertext(body.ciphertext)) {
          response = jsonError('Invalid ciphertext');
        } else {
          const id = randomHex(16);
          response = toResponse(await env.CHAT_STORE.getByName(id).create({
            id,
            creatorToken: randomHex(24),
            recipientToken: randomHex(24),
            creatorSessionId: body.sessionId,
            ttlSeconds: body.ttl_seconds,
            initialMessage: body.ciphertext,
          }));
          ctx.waitUntil(recordStat(env, 'chat'));
        }

      } else if ((method === 'GET' || method === 'DELETE') && (match = path.match(CHAT_ROUTE))) {
        const token = url.searchParams.get('token');
        const sessionId = url.searchParams.get('sessionId');
        const chat = env.CHAT_STORE.getByName(match[1]);
        response = chatAuthError(token, sessionId)
          || toResponse(await (method === 'GET' ? chat.load(token, sessionId) : chat.destroy(token, sessionId)));

      } else if (method === 'POST' && (match = path.match(CHAT_MESSAGE_ROUTE))) {
        const { body, error } = await readJson(request);
        if (error) {
          response = error;
        } else if (!isValidCiphertext(body.ciphertext)) {
          response = jsonError('Invalid ciphertext');
        } else {
          response = chatAuthError(body.token, body.sessionId)
            || toResponse(await env.CHAT_STORE.getByName(match[1]).send(body.token, body.sessionId, body.ciphertext));
        }

      // ===== STATS API =====
      } else if (method === 'GET' && path === '/api/stats') {
        response = Response.json(await env.STATS_STORE.getByName(STATS_NAME).stats());

      // ===== STATIC FILES (R2) =====
      } else if (method === 'GET' && STATIC_FILES[path]) {
        const object = await env.SITE_BUCKET.get(path.slice(1));
        response = object
          ? new Response(object.body, { headers: { 'Content-Type': STATIC_FILES[path] } })
          : notFound();

      // ===== HTML PAGES =====
      } else if (method === 'GET' && (path === '/' || path === '/index.html' || path.startsWith('/view/') || /^\/chat(\/[^/]+)?$/.test(path))) {
        response = renderPage(path, env.CF_ANALYTICS_TOKEN);

      } else {
        response = notFound();
      }

      if (!path.startsWith('/api/')) return response;

      const headers = new Headers(response.headers);
      Object.entries(CORS_HEADERS).forEach(([k, v]) => headers.set(k, v));
      headers.set('Cache-Control', 'no-store');
      return new Response(response.body, { status: response.status, headers });

    } catch (error) {
      console.error(JSON.stringify({ message: 'unhandled error', error: error instanceof Error ? error.message : String(error), path }));
      return Response.json({ success: false, error: 'Internal server error' }, { status: 500, headers: CORS_HEADERS });
    }
  },
};

const MAX_CIPHERTEXT_LENGTH = 1_000_000;
const MAX_BODY_BYTES = MAX_CIPHERTEXT_LENGTH + 10_000;
const MAX_TTL_SECONDS = 7 * 24 * 60 * 60;

const ID = '[a-z0-9]{8,64}';
const NOTE_ROUTE = new RegExp(`^/api/note/(${ID})$`);
const CHAT_ROUTE = new RegExp(`^/api/chat/(${ID})$`);
const CHAT_MESSAGE_ROUTE = new RegExp(`^/api/chat/(${ID})/message$`);

// Single Durable Object instance that holds the daily counters
const STATS_NAME = 'global';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const CSP = "default-src 'none'; img-src data:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const CSP_WITH_ANALYTICS = CSP
  .replace("script-src 'unsafe-inline'", '$& https://static.cloudflareinsights.com')
  .replace("connect-src 'self'", '$& https://cloudflareinsights.com');

const HTML_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
};

const STATIC_FILES = {
  '/google174732a25afed9fc.html': 'text/html; charset=utf-8',
  '/sitemap.xml': 'application/xml; charset=utf-8',
  '/robots.txt': 'text/plain; charset=utf-8',
};

const BASE_URL = 'https://flashpaper.ravers.workers.dev';

const PAGE_META = {
  home: {
    canonical: `${BASE_URL}/`,
    title: 'Flashpaper - Self-Destructing Encrypted Note/Chat',
    description: 'Share end-to-end encrypted, self-destructing notes and chats. No accounts, no tracking, content vanishes after reading.',
  },
  chat: {
    canonical: `${BASE_URL}/chat`,
    title: 'Flashpaper Chat - Self-Destructing Encrypted Chat',
    description: 'Create an end-to-end encrypted, self-destructing chat room. No accounts, no tracking, messages vanish after reading.',
  },
};

// Only the two landing pages are indexable and load analytics. Note and chat links have the
// decryption key in the URL fragment, so no third-party script may run there.
function renderPage(path, analyticsToken) {
  const isChatLanding = path === '/chat';
  const isIndexable = isChatLanding || path === '/' || path === '/index.html';
  const meta = isChatLanding ? PAGE_META.chat : PAGE_META.home;

  let seoMetaTags = `<link rel="canonical" href="${meta.canonical}">
    <meta name="description" content="${meta.description}">
    <title>${meta.title}</title>`;
  if (!isIndexable) {
    seoMetaTags += '\n    <meta name="robots" content="noindex, nofollow">';
  }

  const html = HTML_CONTENT.replace('{{SEO_META_TAGS}}', seoMetaTags);
  const withAnalytics = analyticsToken && isIndexable;
  return new Response(
    withAnalytics
      ? html.replace('{{CF_ANALYTICS_TOKEN}}', analyticsToken)
      : html.replace(/<!-- Cloudflare Web Analytics -->.*<!-- End Cloudflare Web Analytics -->/s, ''),
    { headers: { ...HTML_HEADERS, 'Content-Security-Policy': withAnalytics ? CSP_WITH_ANALYTICS : CSP } }
  );
}


// Returns a real Promise for ctx.waitUntil()
async function recordStat(env, kind) {
  await env.STATS_STORE.getByName(STATS_NAME).record(kind);
}

// Durable Object methods return plain objects; an optional status becomes the HTTP status
function toResponse({ status = 200, ...body }) {
  return Response.json(body, { status });
}

function fail(error, status) {
  return { success: false, error, status };
}

// For comparing hashed values only (fixed-length strings)
function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = encoder.encode(a);
  const bufB = encoder.encode(b);
  if (bufA.byteLength !== bufB.byteLength) return false;
  return crypto.subtle.timingSafeEqual(bufA, bufB);
}

function toHex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function randomHex(byteLength) {
  return toHex(crypto.getRandomValues(new Uint8Array(byteLength)));
}

// Returns { body } or { error }. Counts bytes while reading, because chunked requests have no Content-Length.
async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) return { error: jsonError('Message is too long', 413) };
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(await new Blob(chunks).text());
    if (body && typeof body === 'object') return { body };
  } catch {}
  return { error: jsonError('Invalid JSON body') };
}

function jsonError(error, status = 400) {
  return toResponse(fail(error, status));
}

function notFound() {
  return new Response('Not Found', { status: 404 });
}

function isShortString(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

function isValidCiphertext(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_CIPHERTEXT_LENGTH;
}

function chatAuthError(token, sessionId) {
  if (!isShortString(token)) return jsonError('Token required', 401);
  if (!isShortString(sessionId)) return jsonError('Session ID required', 401);
  return null;
}

function ttlMs(ttlSeconds, defaultSeconds) {
  const seconds = Number.isFinite(ttlSeconds) && ttlSeconds > 0
    ? Math.min(ttlSeconds, MAX_TTL_SECONDS)
    : defaultSeconds;
  return seconds * 1000;
}

// YYYY-MM-DD in UTC
function utcDate(daysAgo = 0) {
  return new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
}

async function hashToken(token) {
  const hashBuffer = await crypto.subtle.digest('SHA-256', encoder.encode(token));
  return toHex(new Uint8Array(hashBuffer));
}

// Reads without creating the table, so looking up an unknown id never writes to storage
// and leaves nothing behind to clean up
function firstRow(sql, table, columns) {
  const exists = sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`, table).toArray().length > 0;
  return exists ? sql.exec(`SELECT ${columns} FROM ${table} LIMIT 1`).toArray()[0] : undefined;
}

// Durable Object that holds one item and deletes all of its storage when the item is gone.
// deleteAll() also removes the alarm (compatibility date 2026-02-24 or later).
class EphemeralStore extends DurableObject {
  sql = this.ctx.storage.sql;

  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}

// ===== NOTE STORE =====
const NOTES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS notes (
    id TEXT PRIMARY KEY,
    ciphertext TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER
  )
`;

export class NoteStore extends EphemeralStore {
  async store(id, ciphertext, ttlSeconds) {
    const now = Date.now();
    const expiresAt = now + ttlMs(ttlSeconds, MAX_TTL_SECONDS);

    this.sql.exec(NOTES_SCHEMA);
    this.sql.exec(
      `INSERT INTO notes (id, ciphertext, created_at, expires_at) VALUES (?, ?, ?, ?)`,
      id, ciphertext, now, expiresAt
    );
    await this.ctx.storage.setAlarm(expiresAt);

    return { success: true, id };
  }

  async retrieve() {
    const note = firstRow(this.sql, 'notes', 'ciphertext, expires_at');
    if (!note) return fail('Note not found or already read', 404);

    await this.ctx.storage.deleteAll();

    if (note.expires_at && Date.now() > note.expires_at) return fail('Note has expired', 404);
    return { success: true, ciphertext: note.ciphertext };
  }
}

// ===== CHAT STORE =====
const CHATS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS chats (
    id TEXT PRIMARY KEY,
    creator_token_hash TEXT NOT NULL,
    recipient_token_hash TEXT NOT NULL,
    creator_session_hash TEXT,
    recipient_session_hash TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    current_message TEXT,
    current_sender TEXT,
    message_at INTEGER,
    message_read INTEGER DEFAULT 0
  )
`;

export class ChatStore extends EphemeralStore {
  async create({ id, creatorToken, recipientToken, creatorSessionId, ttlSeconds, initialMessage }) {
    const now = Date.now();
    const expiresAt = now + ttlMs(ttlSeconds, 24 * 60 * 60);

    const [creatorHash, recipientHash, creatorSessionHash] = await Promise.all([
      hashToken(creatorToken),
      hashToken(recipientToken),
      hashToken(creatorSessionId),
    ]);

    this.sql.exec(CHATS_SCHEMA);
    this.sql.exec(
      `INSERT INTO chats (id, creator_token_hash, recipient_token_hash, creator_session_hash, recipient_session_hash, created_at, expires_at, current_message, current_sender, message_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
      id, creatorHash, recipientHash, creatorSessionHash, now, expiresAt,
      initialMessage || null,
      initialMessage ? 'creator' : null,
      initialMessage ? now : null
    );
    await this.ctx.storage.setAlarm(expiresAt);

    return { success: true, id, creatorToken, recipientToken, expiresAt };
  }

  async load(token, sessionId) {
    const auth = await this.#authorize(token, sessionId);
    if (!auth.chat) return auth;
    const { chat, role } = auth;

    const hasMessage = !!chat.current_message;
    const isMyMessage = chat.current_sender === role;
    const isIncoming = hasMessage && !isMyMessage;

    if (isIncoming && !chat.message_read) {
      this.sql.exec(`UPDATE chats SET message_read = 1 WHERE id = ?`, chat.id);
    }

    return {
      success: true,
      role,
      expiresAt: chat.expires_at,
      hasMessage,
      isMyMessage,
      messageRead: !!chat.message_read,
      // The sender never needs their own message back
      ciphertext: isIncoming ? chat.current_message : null,
      messageAt: chat.message_at
    };
  }

  async send(token, sessionId, ciphertext) {
    const auth = await this.#authorize(token, sessionId);
    if (!auth.chat) return auth;
    const { chat, role } = auth;

    if (chat.current_message && chat.current_sender !== role && !chat.message_read) {
      return fail('A new message arrived before yours was sent. Read it first, then send yours again.', 409);
    }

    const now = Date.now();
    this.sql.exec(
      `UPDATE chats SET current_message = ?, current_sender = ?, message_at = ?, message_read = 0 WHERE id = ?`,
      ciphertext, role, now, chat.id
    );

    return { success: true, messageAt: now };
  }

  async destroy(token, sessionId) {
    const auth = await this.#authorize(token, sessionId);
    if (!auth.chat) return auth;

    await this.ctx.storage.deleteAll();

    return { success: true, message: 'Chat destroyed' };
  }

  // Returns { chat, role } on success, or a failure result.
  // Binds the token to the caller's session on first access and rejects other sessions after that.
  async #authorize(token, sessionId) {
    // Hashed before reading the row so the check-and-bind below runs without yielding
    const [tokenHash, sessionHash] = await Promise.all([hashToken(token), hashToken(sessionId)]);

    const chat = firstRow(this.sql, 'chats', '*');
    if (!chat) return fail('Chat not found or expired', 404);
    if (Date.now() > chat.expires_at) {
      await this.ctx.storage.deleteAll();
      return fail('Chat has expired', 404);
    }

    const isCreator = timingSafeEqual(tokenHash, chat.creator_token_hash);
    const isRecipient = timingSafeEqual(tokenHash, chat.recipient_token_hash);
    if (!isCreator && !isRecipient) {
      return fail('Invalid token', 401);
    }

    const sessionCol = isCreator ? 'creator_session_hash' : 'recipient_session_hash';
    if (!chat[sessionCol]) {
      this.sql.exec(`UPDATE chats SET ${sessionCol} = ? WHERE id = ?`, sessionHash, chat.id);
    } else if (!timingSafeEqual(chat[sessionCol], sessionHash)) {
      return fail('Session mismatch - this chat is bound to another browser', 403);
    }

    return { chat, role: isCreator ? 'creator' : 'recipient' };
  }
}

// ===== STATS STORE =====
export class StatsStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS stats (
        date TEXT PRIMARY KEY,
        note_count INTEGER NOT NULL DEFAULT 0,
        chat_count INTEGER NOT NULL DEFAULT 0
      )
    `);
  }

  record(kind) {
    const isNote = kind === 'note';
    this.sql.exec(`
      INSERT INTO stats (date, note_count, chat_count) VALUES (?, ?, ?)
      ON CONFLICT(date) DO UPDATE SET
        note_count = note_count + excluded.note_count,
        chat_count = chat_count + excluded.chat_count
    `, utcDate(), isNote ? 1 : 0, isNote ? 0 : 1);
  }

  stats() {
    // One row per day, so loading all of them is cheap
    const rows = this.sql.exec(`SELECT date, note_count, chat_count FROM stats ORDER BY date ASC`).toArray();
    const periods = { last_24h: utcDate(1), last_7d: utcDate(7), last_30d: utcDate(30), last_365d: utcDate(365), all_time: '' };

    const notes = {}, chats = {};
    for (const [label, since] of Object.entries(periods)) {
      const inPeriod = rows.filter(row => row.date >= since);
      notes[label] = inPeriod.reduce((sum, row) => sum + row.note_count, 0);
      chats[label] = inPeriod.reduce((sum, row) => sum + row.chat_count, 0);
    }

    return {
      notes,
      chats,
      daily: rows.filter(row => row.date >= periods.last_30d),
      generated_at: new Date().toISOString()
    };
  }
}

const ICON_FLAME = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12.4 2c.8 3.3-1 5.2-2.7 7C8.1 10.7 6 12.7 6 15.8a6 6 0 0 0 12 0c0-2.2-.9-3.8-2.1-5-.5 1.6-1.4 2.3-2.2 2.4.6-3.4.1-7.4-1.3-11.2z"/></svg>';
const ICON_COPY = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>';
const ICON_SHARE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15V3m0 0L8 7m4-4 4 4M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/></svg>';

// ===== UNIFIED HTML =====
const HTML_CONTENT = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
    <meta name="theme-color" content="#0a0a0b">
    <meta name="color-scheme" content="dark">
    <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Crect width='24' height='24' rx='6' fill='%230a0a0b'/%3E%3Cpath fill='%23ff6a2b' d='M12.4 3c.7 2.9-.9 4.6-2.4 6.2C8.6 10.7 7 12.4 7 15.2a5 5 0 0 0 10 0c0-1.9-.8-3.3-1.8-4.3-.4 1.4-1.2 2-1.9 2.1.5-3 .1-6.6-.9-10z'/%3E%3C/svg%3E">
    {{SEO_META_TAGS}}
    <style>
        :root {
            --bg: #0a0a0b;
            --surface: #141416;
            --surface-2: #1c1c20;
            --line: #2c2c33;
            --text: #f4f4f5;
            --muted: #a1a1aa;
            --note: #ff6a2b;
            --note-2: #ffb347;
            --chat: #7c9bff;
            --chat-2: #9fe3ff;
            --danger: #ff5a5f;
            --ok: #4ade80;
            --accent: var(--note);
            --accent-2: var(--note-2);
            --on-accent: #0a0a0b;
            --mono: ui-monospace, 'SF Mono', SFMono-Regular, Menlo, Consolas, monospace;
            --radius: 16px;
        }

        body[data-mode="chat"] { --accent: var(--chat); --accent-2: var(--chat-2); }

        * { box-sizing: border-box; margin: 0; padding: 0; -webkit-tap-highlight-color: transparent; }

        html { -webkit-text-size-adjust: 100%; }

        body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif;
            background: var(--bg);
            color: var(--text);
            line-height: 1.5;
            min-height: 100vh;
            min-height: 100dvh;
            overflow-x: hidden;
        }

        body::before {
            content: "";
            position: fixed;
            inset: -30vh -20vw auto -20vw;
            height: 70vh;
            background: radial-gradient(ellipse at 50% 0%, var(--accent), transparent 62%);
            opacity: 0.16;
            pointer-events: none;
            transition: background 0.4s;
            z-index: 0;
        }

        .app {
            position: relative;
            z-index: 1;
            max-width: 560px;
            margin: 0 auto;
            padding: env(safe-area-inset-top) max(16px, env(safe-area-inset-right)) 0 max(16px, env(safe-area-inset-left));
            min-height: 100vh;
            min-height: 100dvh;
            display: flex;
            flex-direction: column;
        }

        .hidden { display: none !important; }

        /* Top bar */
        .top {
            display: flex;
            align-items: center;
            justify-content: space-between;
            padding: 16px 0 12px;
        }

        .brand {
            display: inline-flex;
            align-items: center;
            gap: 8px;
            color: var(--text);
            text-decoration: none;
            font-family: var(--mono);
            font-weight: 700;
            font-size: 0.95rem;
            letter-spacing: 0.18em;
        }

        .brand svg { width: 22px; height: 22px; fill: var(--accent); transition: fill 0.3s; }

        .badge {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            font-family: var(--mono);
            font-size: 0.7rem;
            letter-spacing: 0.06em;
            text-transform: uppercase;
            color: var(--muted);
            border: 1px solid var(--line);
            border-radius: 999px;
            padding: 5px 10px;
            white-space: nowrap;
        }

        .badge-short { display: none; }

        @media (max-width: 379px) {
            .badge-long { display: none; }
            .badge-short { display: inline; }
        }

        .badge::before {
            content: "";
            width: 6px;
            height: 6px;
            border-radius: 50%;
            background: var(--ok);
            box-shadow: 0 0 8px var(--ok);
        }

        /* Segmented tabs */
        .seg {
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 4px;
            padding: 4px;
            background: var(--surface);
            border: 1px solid var(--line);
            border-radius: 14px;
            margin-bottom: 20px;
        }

        .seg button {
            min-height: 44px;
            border: 0;
            border-radius: 10px;
            background: transparent;
            color: var(--muted);
            font: inherit;
            font-weight: 600;
            font-size: 0.95rem;
            cursor: pointer;
            transition: background 0.2s, color 0.2s;
        }

        .seg button[aria-selected="true"] { background: var(--accent); color: var(--on-accent); }

        main { flex: 1; display: flex; flex-direction: column; }

        .view { flex: 1; display: flex; flex-direction: column; animation: rise 0.35s ease both; }

        @keyframes rise {
            from { opacity: 0; transform: translateY(8px); }
            to { opacity: 1; transform: none; }
        }

        .headline {
            font-size: clamp(1.75rem, 7.4vw, 2.6rem);
            line-height: 1.08;
            font-weight: 800;
            letter-spacing: -0.035em;
            margin-bottom: 18px;
        }

        .headline em {
            font-style: normal;
            background: linear-gradient(100deg, var(--accent), var(--accent-2));
            -webkit-background-clip: text;
            background-clip: text;
            color: transparent;
        }

        .lead { color: var(--muted); font-size: 1rem; margin-bottom: 20px; }

        /* Fields */
        .field {
            background: var(--surface);
            border: 1px solid var(--line);
            border-radius: var(--radius);
            transition: border-color 0.2s, box-shadow 0.2s;
        }

        .field:focus-within {
            border-color: var(--accent);
            box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 22%, transparent);
        }

        textarea {
            display: block;
            width: 100%;
            min-height: 168px;
            background: transparent;
            border: 0;
            outline: 0;
            color: var(--text);
            font: inherit;
            font-size: 1.0625rem;
            line-height: 1.5;
            padding: 16px;
            resize: none;
        }

        textarea::placeholder { color: #71717a; }

        .field-foot {
            display: flex;
            justify-content: space-between;
            gap: 12px;
            padding: 10px 16px 12px;
            border-top: 1px solid var(--line);
            font-family: var(--mono);
            font-size: 0.72rem;
            color: var(--muted);
        }

        /* TTL chips */
        .chips { border: 0; margin-top: 18px; }

        .chips legend, .label {
            font-family: var(--mono);
            font-size: 0.72rem;
            letter-spacing: 0.08em;
            text-transform: uppercase;
            color: var(--muted);
            margin-bottom: 8px;
        }

        .chip-row { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }

        .chip-row input { position: absolute; opacity: 0; pointer-events: none; }

        .chip-row label {
            display: flex;
            align-items: center;
            justify-content: center;
            min-height: 48px;
            border: 1px solid var(--line);
            border-radius: 12px;
            background: var(--surface);
            color: var(--muted);
            font-weight: 600;
            font-size: 0.95rem;
            cursor: pointer;
            transition: border-color 0.2s, color 0.2s, background 0.2s;
        }

        .chip-row input:checked + label {
            border-color: var(--accent);
            color: var(--accent);
            background: color-mix(in srgb, var(--accent) 10%, var(--surface));
        }

        .chip-row input:focus-visible + label { outline: 2px solid var(--accent); outline-offset: 2px; }

        /* Buttons */
        .btn {
            position: relative;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            gap: 8px;
            width: 100%;
            min-height: 54px;
            padding: 0 14px;
            white-space: nowrap;
            border: 1px solid transparent;
            border-radius: 14px;
            background: var(--accent);
            color: var(--on-accent);
            font: inherit;
            font-weight: 700;
            font-size: 1.0625rem;
            cursor: pointer;
            transition: transform 0.1s, filter 0.2s, background 0.2s;
        }

        .btn:active { transform: scale(0.98); }
        .btn:hover { filter: brightness(1.08); }
        .btn:disabled { cursor: not-allowed; filter: saturate(0.6) brightness(0.8); }
        .btn:focus-visible, .seg button:focus-visible, .send:focus-visible, .linkbox:focus-visible { outline: 2px solid var(--text); outline-offset: 2px; }

        .btn.ghost { background: var(--surface); border-color: var(--line); color: var(--text); }
        .btn.quiet { background: transparent; color: var(--muted); min-height: 48px; font-weight: 600; font-size: 0.95rem; }
        .btn.danger { background: var(--danger); color: #0a0a0b; }
        .btn.danger-ghost { background: transparent; border-color: var(--line); color: var(--danger); }
        .btn svg { width: 20px; height: 20px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; flex: none; }

        .btn.busy { color: transparent !important; }
        .btn.busy::after {
            content: "";
            position: absolute;
            width: 20px;
            height: 20px;
            border: 2.5px solid rgba(10, 10, 11, 0.3);
            border-top-color: #0a0a0b;
            border-radius: 50%;
            animation: spin 0.8s linear infinite;
        }

        @keyframes spin { to { transform: rotate(360deg); } }

        .row { display: flex; gap: 8px; }
        .row .btn { flex: 1; }
        .share-btn { display: none; }
        .can-share .share-btn { display: inline-flex; }

        /* Sticky call to action */
        .cta {
            position: sticky;
            bottom: 0;
            z-index: 5;
            margin-top: 18px;
            padding: 12px 0 calc(12px + env(safe-area-inset-bottom));
            background: linear-gradient(to top, var(--bg) 72%, transparent);
        }

        /* Result panel */
        .result { animation: rise 0.35s ease both; }

        .result-head {
            display: flex;
            align-items: center;
            gap: 10px;
            font-size: 1.5rem;
            font-weight: 800;
            letter-spacing: -0.02em;
            margin-bottom: 6px;
        }

        .check {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            width: 30px;
            height: 30px;
            border-radius: 50%;
            background: var(--accent);
            color: var(--on-accent);
            font-size: 1rem;
            flex: none;
        }

        .linkbox {
            display: block;
            width: 100%;
            text-align: left;
            font-family: var(--mono);
            font-size: 0.85rem;
            line-height: 1.55;
            color: var(--text);
            word-break: break-all;
            -webkit-user-select: all;
            user-select: all;
            background: var(--surface);
            border: 1px dashed color-mix(in srgb, var(--accent) 60%, var(--line));
            border-radius: var(--radius);
            padding: 14px 16px;
            margin-bottom: 12px;
            cursor: pointer;
        }

        .stack > * + * { margin-top: 8px; }

        /* How it works */
        details.facts {
            margin: 22px 0 8px;
            border: 1px solid var(--line);
            border-radius: var(--radius);
            background: var(--surface);
        }

        details.facts summary {
            list-style: none;
            display: flex;
            align-items: center;
            justify-content: space-between;
            min-height: 52px;
            padding: 0 16px;
            font-weight: 600;
            cursor: pointer;
        }

        details.facts summary::-webkit-details-marker { display: none; }
        details.facts summary::after { content: "+"; font-family: var(--mono); font-size: 1.2rem; color: var(--accent); }
        details.facts[open] summary::after { content: "−"; }

        details.facts ol { list-style: none; padding: 0 16px 16px; counter-reset: step; }

        details.facts li {
            counter-increment: step;
            position: relative;
            padding: 8px 0 8px 36px;
            color: var(--muted);
            font-size: 0.95rem;
        }

        details.facts li::before {
            content: counter(step);
            position: absolute;
            left: 0;
            top: 8px;
            width: 24px;
            height: 24px;
            border-radius: 50%;
            border: 1px solid var(--accent);
            color: var(--accent);
            font-family: var(--mono);
            font-size: 0.75rem;
            display: flex;
            align-items: center;
            justify-content: center;
        }

        /* Gate, empty, and error states */
        .gate { flex: 1; display: flex; flex-direction: column; justify-content: center; padding: 24px 0; }

        .glyph {
            width: 72px;
            height: 72px;
            border-radius: 22px;
            display: flex;
            align-items: center;
            justify-content: center;
            background: color-mix(in srgb, var(--accent) 14%, var(--surface));
            border: 1px solid color-mix(in srgb, var(--accent) 40%, var(--line));
            margin-bottom: 20px;
        }

        .glyph svg { width: 36px; height: 36px; fill: var(--accent); }
        .glyph.flicker svg { animation: flicker 2.4s ease-in-out infinite; transform-origin: 50% 90%; }
        .glyph.danger { background: color-mix(in srgb, var(--danger) 14%, var(--surface)); border-color: color-mix(in srgb, var(--danger) 40%, var(--line)); }
        .glyph.danger svg { fill: none; stroke: var(--danger); stroke-width: 2; stroke-linecap: round; }

        @keyframes flicker {
            0%, 100% { transform: scale(1) rotate(-1deg); }
            40% { transform: scale(1.07, 1.1) rotate(2deg); }
            70% { transform: scale(0.97, 1.03) rotate(-2deg); }
        }

        .burned {
            display: flex;
            align-items: center;
            gap: 10px;
            font-size: 0.9rem;
            font-weight: 600;
            color: var(--accent);
            background: color-mix(in srgb, var(--accent) 10%, var(--surface));
            border: 1px solid color-mix(in srgb, var(--accent) 35%, var(--line));
            border-radius: 12px;
            padding: 12px 14px;
            margin-bottom: 12px;
        }

        .burned svg { width: 18px; height: 18px; fill: currentColor; flex: none; }

        .message {
            background: var(--surface);
            border: 1px solid var(--line);
            border-radius: var(--radius);
            padding: 18px 16px;
            font-size: 1.0625rem;
            line-height: 1.6;
            white-space: pre-wrap;
            overflow-wrap: anywhere;
            margin-bottom: 12px;
            animation: reveal 0.6s ease both;
        }

        @keyframes reveal {
            from { opacity: 0; filter: blur(8px); }
            to { opacity: 1; filter: none; }
        }

        /* Chat session */
        .statusbar {
            display: flex;
            align-items: center;
            gap: 8px;
            min-height: 44px;
            padding: 0 14px;
            background: var(--surface);
            border: 1px solid var(--line);
            border-radius: 12px;
            font-size: 0.9rem;
            font-weight: 600;
            margin-bottom: 16px;
        }

        .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--ok); box-shadow: 0 0 8px var(--ok); flex: none; }
        .dot.waiting { background: var(--accent); box-shadow: 0 0 8px var(--accent); animation: pulse 1.6s ease-in-out infinite; }
        .dot.error { background: var(--danger); box-shadow: 0 0 8px var(--danger); }

        @keyframes pulse { 50% { opacity: 0.35; } }

        .spacer { flex: 1; }
        #expires-in { font-family: var(--mono); font-size: 0.75rem; font-weight: 400; color: var(--muted); white-space: nowrap; }

        .stage { flex: 1; display: flex; flex-direction: column; justify-content: center; min-height: 180px; }

        .empty { text-align: center; color: var(--muted); padding: 24px 0; }
        .empty strong { display: block; color: var(--text); font-size: 1.15rem; margin-bottom: 4px; }

        .rings { position: relative; width: 56px; height: 56px; margin: 0 auto 18px; }
        .rings::before, .rings::after {
            content: "";
            position: absolute;
            inset: 0;
            border-radius: 50%;
            border: 2px solid var(--accent);
            animation: ring 2.4s ease-out infinite;
        }
        .rings::after { animation-delay: 1.2s; }

        @keyframes ring {
            from { transform: scale(0.3); opacity: 1; }
            to { transform: scale(1); opacity: 0; }
        }

        .meta { font-family: var(--mono); font-size: 0.72rem; letter-spacing: 0.06em; text-transform: uppercase; color: var(--muted); margin-bottom: 8px; }

        #message-display .message { border-color: color-mix(in srgb, var(--accent) 45%, var(--line)); border-radius: 4px 18px 18px 18px; }

        .composer-wrap {
            position: sticky;
            bottom: 0;
            z-index: 5;
            padding: 12px 0 8px;
            background: linear-gradient(to top, var(--bg) 80%, transparent);
        }

        .composer { display: flex; align-items: flex-end; gap: 8px; padding: 6px 6px 6px 4px; border-radius: 26px; }
        .composer textarea { min-height: 44px; max-height: 40vh; padding: 10px 12px; }

        .send {
            flex: none;
            width: 44px;
            height: 44px;
            border: 0;
            border-radius: 50%;
            background: var(--accent);
            color: var(--on-accent);
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            transition: transform 0.1s, filter 0.2s;
        }

        .send:active { transform: scale(0.94); }
        .send:disabled { filter: saturate(0.5) brightness(0.7); }
        .send svg { width: 22px; height: 22px; fill: none; stroke: currentColor; stroke-width: 2.5; stroke-linecap: round; stroke-linejoin: round; }

        .hint { font-size: 0.8rem; color: var(--muted); text-align: center; margin-top: 8px; }

        .chat-actions { display: flex; gap: 8px; padding-bottom: calc(12px + env(safe-area-inset-bottom)); }
        .chat-actions .btn { flex: 1; min-height: 46px; font-size: 0.9rem; font-weight: 600; }

        /* Sheets */
        .overlay {
            position: fixed;
            inset: 0;
            z-index: 100;
            display: flex;
            align-items: flex-end;
            justify-content: center;
            background: rgba(0, 0, 0, 0.7);
            -webkit-backdrop-filter: blur(6px);
            backdrop-filter: blur(6px);
            opacity: 0;
            visibility: hidden;
            transition: opacity 0.2s, visibility 0.2s;
        }

        /* Visible at once, not after a transition step, so that focus() works on opening */
        .overlay.show { opacity: 1; visibility: visible; transition: opacity 0.2s; }

        .sheet {
            width: 100%;
            max-width: 480px;
            background: var(--surface-2);
            border: 1px solid var(--line);
            border-bottom: 0;
            border-radius: 24px 24px 0 0;
            padding: 12px 20px calc(20px + env(safe-area-inset-bottom));
            transform: translateY(100%);
            transition: transform 0.28s cubic-bezier(0.2, 0.8, 0.2, 1);
        }

        .overlay.show .sheet { transform: none; }
        .sheet::before { content: ""; display: block; width: 40px; height: 4px; border-radius: 2px; background: var(--line); margin: 0 auto 18px; }
        .sheet-title { font-size: 1.25rem; font-weight: 800; letter-spacing: -0.02em; margin-bottom: 6px; }
        .sheet-text { color: var(--muted); margin-bottom: 20px; }

        /* Toast */
        .toast {
            position: fixed;
            left: 50%;
            bottom: calc(96px + env(safe-area-inset-bottom));
            z-index: 200;
            transform: translate(-50%, 12px);
            width: max-content;
            max-width: calc(100vw - 32px);
            text-align: center;
            background: var(--text);
            color: var(--bg);
            font-weight: 600;
            font-size: 0.9rem;
            padding: 10px 16px;
            border-radius: 18px;
            opacity: 0;
            pointer-events: none;
            transition: opacity 0.2s, transform 0.2s;
        }

        .toast.show { opacity: 1; transform: translate(-50%, 0); }

        footer {
            padding: 16px 0 calc(20px + env(safe-area-inset-bottom));
            color: #71717a;
            font-size: 0.78rem;
            text-align: center;
        }

        footer a { color: var(--muted); text-decoration: none; padding: 8px 2px; }
        footer a:hover { color: var(--text); }

        @media (min-width: 600px) {
            .top { padding-top: 28px; }
            .seg { margin-bottom: 32px; }
            .overlay { align-items: center; }
            .sheet { border-bottom: 1px solid var(--line); border-radius: 24px; padding: 24px 20px 20px; transform: scale(0.95); }
            .sheet::before { display: none; }
            textarea { min-height: 200px; }
        }

        @media (prefers-reduced-motion: reduce) {
            *, *::before, *::after { animation-duration: 0.01ms !important; animation-iteration-count: 1 !important; transition: none !important; }
        }
    </style>
</head>
<body data-mode="note">
    <div class="app">
        <header class="top">
            <a class="brand" href="/" aria-label="Flashpaper home">
                ${ICON_FLAME}
                <span>FLASHPAPER</span>
            </a>
            <span class="badge"><span class="badge-long">End-to-end encrypted</span><span class="badge-short">E2E encrypted</span></span>
        </header>

        <nav class="seg" id="tabs" role="tablist" aria-label="Mode">
            <button type="button" role="tab" id="tab-note" aria-selected="true" onclick="switchTab('note')">Note</button>
            <button type="button" role="tab" id="tab-chat" aria-selected="false" onclick="switchTab('chat')">Chat</button>
        </nav>

        <main>
            <!-- NOTE CREATE MODE -->
            <section id="note-create-mode" class="view">
                <div id="note-form">
                    <h1 class="headline">Send a secret that <em>burns after reading.</em></h1>
                    <div class="field">
                        <textarea id="note-input" placeholder="Write your secret note…" aria-label="Secret note" autocomplete="off" autocapitalize="sentences" spellcheck="false"></textarea>
                        <div class="field-foot">
                            <span>Encrypted on this device</span>
                            <span id="note-count">0</span>
                        </div>
                    </div>
                    <fieldset class="chips">
                        <legend>Expires after</legend>
                        <div class="chip-row">
                            <input type="radio" name="note-ttl" id="note-ttl-1h" value="3600"><label for="note-ttl-1h">1 hour</label>
                            <input type="radio" name="note-ttl" id="note-ttl-24h" value="86400" checked><label for="note-ttl-24h">24 hours</label>
                            <input type="radio" name="note-ttl" id="note-ttl-7d" value="604800"><label for="note-ttl-7d">7 days</label>
                        </div>
                    </fieldset>
                    <div class="cta">
                        <button type="button" id="note-create-btn" class="btn" onclick="createNote()">Create secret link</button>
                    </div>
                </div>

                <div id="note-result" class="result hidden">
                    <div class="result-head"><span class="check">✓</span>Your link is ready</div>
                    <p class="lead">It opens once. After that, the note is gone for good.</p>
                    <button type="button" class="linkbox" id="note-result-link" onclick="copyText(noteLink)" aria-label="Copy link"></button>
                    <div class="stack">
                        <div class="row">
                            <button type="button" class="btn" onclick="copyText(noteLink)">
                                ${ICON_COPY}Copy link
                            </button>
                            <button type="button" class="btn ghost share-btn" onclick="shareUrl(noteLink)">
                                ${ICON_SHARE}Share
                            </button>
                        </div>
                        <button type="button" class="btn quiet" onclick="resetNote()">Write another note</button>
                    </div>
                </div>

                <details class="facts">
                    <summary>How it works</summary>
                    <ol>
                        <li>Your note is encrypted in your browser with AES-256-GCM before it leaves this device.</li>
                        <li>The key lives only in the link, after the # sign. It is never sent to the server.</li>
                        <li>The first person to open the link reads the note, and the server deletes it immediately.</li>
                        <li>Unopened notes are deleted when they expire.</li>
                    </ol>
                </details>
            </section>

            <!-- NOTE VIEW MODE -->
            <section id="note-view-mode" class="view hidden">
                <div id="note-gate" class="gate">
                    <div class="glyph flicker">${ICON_FLAME}</div>
                    <h1 class="headline">Someone sent you a <em>secret note.</em></h1>
                    <p class="lead">You can open it only once. The moment you reveal it, it is destroyed on the server. Make sure you are ready to read it.</p>
                    <div class="cta">
                        <button type="button" id="note-reveal-btn" class="btn" onclick="revealNote()">Reveal and destroy</button>
                    </div>
                </div>
                <div id="note-display" class="hidden">
                    <div class="burned">
                        ${ICON_FLAME}
                        Destroyed on the server. This screen is the only copy.
                    </div>
                    <div id="note-content" class="message"></div>
                    <div class="stack">
                        <button type="button" class="btn" onclick="copyText($('note-content').textContent)">
                            ${ICON_COPY}Copy note
                        </button>
                        <button type="button" class="btn quiet" onclick="window.location.href='/'">Write your own note</button>
                    </div>
                </div>
            </section>

            <!-- CHAT CREATE MODE -->
            <section id="chat-create-mode" class="view hidden">
                <div id="chat-form">
                    <h1 class="headline">A private chat that <em>leaves no history.</em></h1>
                    <div class="field">
                        <textarea id="chat-initial-message" placeholder="Write your first message (optional)…" aria-label="First message" autocomplete="off" spellcheck="false"></textarea>
                        <div class="field-foot">
                            <span>Encrypted on this device</span>
                            <span>One message at a time</span>
                        </div>
                    </div>
                    <fieldset class="chips">
                        <legend>Chat expires after</legend>
                        <div class="chip-row">
                            <input type="radio" name="chat-ttl" id="chat-ttl-1h" value="3600"><label for="chat-ttl-1h">1 hour</label>
                            <input type="radio" name="chat-ttl" id="chat-ttl-24h" value="86400" checked><label for="chat-ttl-24h">24 hours</label>
                            <input type="radio" name="chat-ttl" id="chat-ttl-7d" value="604800"><label for="chat-ttl-7d">7 days</label>
                        </div>
                    </fieldset>
                    <div class="cta">
                        <button type="button" id="chat-create-btn" class="btn" onclick="createChat()">Start secure chat</button>
                    </div>
                </div>

                <div id="chat-result" class="result hidden">
                    <div class="result-head"><span class="check">✓</span>Chat created</div>
                    <p class="lead">Step 1: send this invite link to your contact. Step 2: open the chat on this device.</p>
                    <div class="label">Invite link for your contact</div>
                    <button type="button" class="linkbox" id="chat-result-link" onclick="copyText(shareLink)" aria-label="Copy invite link"></button>
                    <div class="stack">
                        <div class="row">
                            <button type="button" class="btn ghost" onclick="copyText(shareLink)">
                                ${ICON_COPY}Copy invite
                            </button>
                            <button type="button" class="btn ghost share-btn" onclick="shareUrl(shareLink)">
                                ${ICON_SHARE}Share
                            </button>
                        </div>
                        <button type="button" class="btn" onclick="location.href = creatorLink">Open chat
                            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14m0 0-6-6m6 6-6 6"/></svg>
                        </button>
                    </div>
                    <p class="hint">Your side of the chat opens only from this screen, so open it before leaving.</p>
                </div>

                <details class="facts">
                    <summary>How secure chat works</summary>
                    <ol>
                        <li>Messages are encrypted in your browser with AES-256-GCM.</li>
                        <li>Only one message exists at a time. Replying destroys the previous one.</li>
                        <li>Each link is bound to the first browser that opens it.</li>
                        <li>The key lives only in the link, after the # sign. It is never sent to the server.</li>
                        <li>The whole chat is deleted when it expires, or when either side destroys it.</li>
                    </ol>
                </details>
            </section>

            <!-- CHAT SESSION MODE -->
            <section id="chat-session-mode" class="view hidden">
                <div class="statusbar" role="status">
                    <span class="dot waiting" id="status-dot"></span>
                    <span id="status-text">Connecting…</span>
                    <span class="spacer"></span>
                    <span id="expires-in"></span>
                </div>

                <div class="stage" id="message-area">
                    <div id="no-message" class="empty">
                        <strong>No messages yet</strong>
                        Send the first one below.
                    </div>
                    <div id="message-display" class="hidden">
                        <div class="meta" id="message-meta"></div>
                        <div class="message" id="message-content"></div>
                        <button type="button" class="btn quiet" onclick="copyText($('message-content').textContent)">Copy message</button>
                    </div>
                    <div id="waiting-display" class="empty hidden">
                        <div class="rings"></div>
                        <strong id="waiting-title">Sent. Waiting for a reply…</strong>
                        Checking every 10 seconds.
                    </div>
                </div>

                <div id="reply-area" class="composer-wrap">
                    <div class="field composer">
                        <textarea id="reply-input" rows="1" placeholder="Type your reply…" aria-label="Reply" autocomplete="off" spellcheck="false"></textarea>
                        <button type="button" id="send-btn" class="send" onclick="sendMessage()" aria-label="Send message">
                            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5m0 0-6 6m6-6 6 6"/></svg>
                        </button>
                    </div>
                    <p class="hint hidden" id="reply-hint">Sending your reply destroys the message above.</p>
                </div>

                <div class="chat-actions">
                    <button type="button" class="btn ghost" onclick="loadChat()">Refresh</button>
                    <button type="button" class="btn danger-ghost" onclick="destroyChat()">Destroy chat</button>
                </div>
            </section>

            <!-- ERROR MODE -->
            <section id="error-mode" class="view hidden">
                <div class="gate">
                    <div class="glyph danger"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg></div>
                    <h1 class="headline">Nothing to see here.</h1>
                    <p class="lead" id="error-message"></p>
                    <div class="cta">
                        <button type="button" class="btn" onclick="window.location.href='/'">Back to home</button>
                    </div>
                </div>
            </section>
        </main>

        <footer>
            <a href="https://github.com/M-Igashi/flashpaper" target="_blank" rel="noopener">Open source</a> · No accounts · No tracking · Runs on <a href="https://workers.cloudflare.com" target="_blank" rel="noopener">Cloudflare Workers</a>
        </footer>
    </div>

    <!-- Destroy confirmation -->
    <div id="modal-overlay" class="overlay" onclick="closeModal(event)">
        <div class="sheet" role="dialog" aria-modal="true" aria-labelledby="modal-title">
            <div class="sheet-title" id="modal-title">Destroy this chat?</div>
            <div class="sheet-text">The current message and the chat itself are deleted for both of you. This cannot be undone.</div>
            <div class="stack">
                <button type="button" class="btn danger" onclick="confirmDestroyChat()">Destroy chat</button>
                <button type="button" class="btn ghost" onclick="closeModal()">Cancel</button>
            </div>
        </div>
    </div>

    <!-- Alert -->
    <div id="alert-overlay" class="overlay" onclick="closeAlert(event)">
        <div class="sheet" role="alertdialog" aria-modal="true" aria-labelledby="alert-title">
            <div class="sheet-title" id="alert-title">Notice</div>
            <div class="sheet-text" id="alert-message"></div>
            <button type="button" class="btn" onclick="closeAlert()">OK</button>
        </div>
    </div>

    <div id="toast" class="toast" role="status" aria-live="polite"></div>

    <script>
        const $ = id => document.getElementById(id);

        function randomHex(byteLength) {
            return Array.from(crypto.getRandomValues(new Uint8Array(byteLength)), b => b.toString(16).padStart(2, '0')).join('');
        }

        // Session ID management
        function sessionKey(chatId) {
            return 'flashpaper_session_' + chatId;
        }

        function getOrCreateSessionId(chatId) {
            let sessionId = localStorage.getItem(sessionKey(chatId));
            if (!sessionId) {
                sessionId = randomHex(32);
                localStorage.setItem(sessionKey(chatId), sessionId);
            }
            return sessionId;
        }

        function clearSessionId(chatId) {
            localStorage.removeItem(sessionKey(chatId));
        }

        // UI helpers
        let toastTimer = null;

        function toast(message) {
            const el = $('toast');
            el.textContent = message;
            el.classList.add('show');
            clearTimeout(toastTimer);
            toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
        }

        function setBusy(btn, busy) {
            btn.disabled = busy;
            btn.classList.toggle('busy', busy);
        }

        function copyText(text) {
            navigator.clipboard.writeText(text)
                .then(() => toast('Copied to clipboard'))
                .catch(() => toast('Copy failed. Press and hold the text to copy it.'));
        }

        function shareUrl(url) {
            navigator.share({ title: 'Flashpaper', url }).catch(() => {});
        }

        function autoGrow(el) {
            el.style.height = 'auto';
            el.style.height = el.scrollHeight + 'px';
        }

        function selectedTtl(name) {
            return parseInt(document.querySelector('input[name="' + name + '"]:checked').value);
        }

        // Chunked: spreading a large array into fromCharCode overflows the call stack
        function bytesToBase64(bytes) {
            let binary = '';
            for (let i = 0; i < bytes.length; i += 0x8000) {
                binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
            }
            return btoa(binary);
        }

        function base64ToBytes(base64) {
            return Uint8Array.from(atob(base64), c => c.charCodeAt(0));
        }

        function generateKey() {
            return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
        }

        async function exportKey(key) {
            return bytesToBase64(new Uint8Array(await crypto.subtle.exportKey('raw', key)));
        }

        async function importKey(keyStr) {
            return crypto.subtle.importKey('raw', base64ToBytes(keyStr), { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
        }

        async function encrypt(plaintext, key) {
            const data = new TextEncoder().encode(plaintext);
            const iv = crypto.getRandomValues(new Uint8Array(12));
            const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data);
            const combined = new Uint8Array(iv.length + ciphertext.byteLength);
            combined.set(iv);
            combined.set(new Uint8Array(ciphertext), iv.length);
            return bytesToBase64(combined);
        }

        async function decrypt(ciphertextB64, key) {
            const combined = base64ToBytes(ciphertextB64);
            const iv = combined.slice(0, 12);
            const ciphertext = combined.slice(12);
            const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
            return new TextDecoder().decode(decrypted);
        }

        // Throws with the server's error message unless the response has success: true
        async function api(path, method = 'GET', body) {
            const init = { method };
            if (body) {
                init.headers = { 'Content-Type': 'application/json' };
                init.body = JSON.stringify(body);
            }
            const response = await fetch(path, init);
            const data = await response.json().catch(() => ({}));
            if (!data.success) throw new Error(data.error || 'Request failed (' + response.status + ')');
            return data;
        }

        // State
        let noteLink = '';
        let shareLink = '';
        let creatorLink = '';
        let chatId = '';
        let encryptionKey = null;
        let userToken = '';
        let sessionId = '';
        let autoRefreshInterval = null;
        let alertCallback = null;

        function chatUrl() {
            return '/api/chat/' + chatId + '?' + new URLSearchParams({ token: userToken, sessionId });
        }

        function setMode(mode) {
            document.body.dataset.mode = mode;
        }

        // Tab switching
        function switchTab(tab) {
            const isNote = tab === 'note';
            setMode(tab);
            $('tab-note').setAttribute('aria-selected', String(isNote));
            $('tab-chat').setAttribute('aria-selected', String(!isNote));
            $('note-create-mode').classList.toggle('hidden', !isNote);
            $('chat-create-mode').classList.toggle('hidden', isNote);
            history.replaceState(null, '', isNote ? '/' : '/chat');
        }

        function showResult(kind, link) {
            $(kind + '-result-link').textContent = link;
            $(kind + '-form').classList.add('hidden');
            $('tabs').classList.add('hidden');
            $(kind + '-result').classList.remove('hidden');
            window.scrollTo(0, 0);
        }

        // Note functions
        async function createNote() {
            const noteInput = $('note-input');
            const createBtn = $('note-create-btn');

            const plaintext = noteInput.value.trim();
            if (!plaintext) {
                toast('Write a note first');
                noteInput.focus();
                return;
            }

            setBusy(createBtn, true);

            try {
                const key = await generateKey();
                const keyStr = await exportKey(key);
                const ciphertext = await encrypt(plaintext, key);

                const data = await api('/api/note', 'POST', { ciphertext, ttl_seconds: selectedTtl('note-ttl') });

                noteLink = location.origin + '/view/' + data.id + '#' + keyStr;
                noteInput.value = '';
                $('note-count').textContent = '0';
                showResult('note', noteLink);
            } catch (error) {
                showFailure('create note', error);
            } finally {
                setBusy(createBtn, false);
            }
        }

        function resetNote() {
            noteLink = '';
            $('note-result').classList.add('hidden');
            $('note-form').classList.remove('hidden');
            $('tabs').classList.remove('hidden');
            $('note-input').focus();
        }

        async function revealNote() {
            setBusy($('note-reveal-btn'), true);

            try {
                // Checked before fetching, because fetching destroys the note
                const key = await importKey(location.hash.substring(1)).catch(() => {
                    throw new Error('This link is incomplete. The key after the # sign is missing or damaged, so the note was left unopened.');
                });
                const data = await api('/api/note/' + location.pathname.split('/view/')[1]);

                $('note-content').textContent = await decrypt(data.ciphertext, key);
                $('note-gate').classList.add('hidden');
                $('note-display').classList.remove('hidden');
                window.scrollTo(0, 0);
            } catch (error) {
                console.error('Error:', error);
                showError(error.message || 'Failed to decrypt note.');
            }
        }

        // Chat functions
        async function createChat() {
            const initialMessage = $('chat-initial-message').value.trim();
            const createBtn = $('chat-create-btn');

            setBusy(createBtn, true);

            try {
                const key = await generateKey();
                const keyStr = await exportKey(key);
                const newSessionId = randomHex(32);

                const payload = { ttl_seconds: selectedTtl('chat-ttl'), sessionId: newSessionId };
                if (initialMessage) {
                    payload.ciphertext = await encrypt(initialMessage, key);
                }

                const data = await api('/api/chat', 'POST', payload);

                // The creator's page reads the session back after following creatorLink
                localStorage.setItem(sessionKey(data.id), newSessionId);

                const linkBase = location.origin + '/chat/' + data.id + '#' + keyStr + ':';
                creatorLink = linkBase + data.creatorToken;
                shareLink = linkBase + data.recipientToken;

                $('chat-initial-message').value = '';
                showResult('chat', shareLink);
            } catch (error) {
                showFailure('create chat', error);
            } finally {
                setBusy(createBtn, false);
            }
        }

        function setStatus(text, dotClass) {
            $('status-text').textContent = text;
            $('status-dot').className = 'dot' + (dotClass ? ' ' + dotClass : '');
        }

        async function loadChat() {
            try {
                const response = await fetch(chatUrl());
                if (response.status >= 500) throw new Error('Server error ' + response.status);
                const data = await response.json();

                if (!data.success) {
                    // The chat is gone, so leave no record of it here. With a bad token it may still exist.
                    if (response.status !== 401) clearSessionId(chatId);
                    showError(data.error || 'Chat not found');
                    return;
                }

                updateExpiresIn(data.expiresAt);

                const incoming = data.hasMessage && !data.isMyMessage;
                const waiting = data.hasMessage && data.isMyMessage;

                $('no-message').classList.toggle('hidden', data.hasMessage);
                $('message-display').classList.toggle('hidden', !incoming);
                $('waiting-display').classList.toggle('hidden', !waiting);
                $('reply-area').classList.toggle('hidden', waiting);
                $('reply-hint').classList.toggle('hidden', !incoming);

                if (!data.hasMessage) {
                    setStatus('Ready');
                } else if (waiting) {
                    setStatus(data.messageRead ? 'Read' : 'Delivered', 'waiting');
                    $('waiting-title').textContent = data.messageRead
                        ? 'Read. Waiting for a reply…'
                        : 'Sent. Waiting for a reply…';
                } else {
                    setStatus('New message');
                    $('message-content').textContent = await decrypt(data.ciphertext, encryptionKey)
                        .catch(() => 'This message could not be decrypted. The key in your link is damaged.');
                    const time = new Date(data.messageAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                    $('message-meta').textContent = 'Received · ' + time;
                }
            } catch (error) {
                console.error('Error:', error);
                setStatus('Connection problem, retrying…', 'error');
            }
        }

        function updateExpiresIn(expiresAt) {
            const remaining = expiresAt - Date.now();
            const el = $('expires-in');

            if (remaining <= 0) {
                el.textContent = 'Expired';
                stopAutoRefresh();
                return;
            }

            const hours = Math.floor(remaining / (1000 * 60 * 60));
            const minutes = Math.floor((remaining % (1000 * 60 * 60)) / (1000 * 60));

            if (hours > 24) {
                el.textContent = 'Expires in ' + Math.floor(hours / 24) + 'd';
            } else if (hours > 0) {
                el.textContent = 'Expires in ' + hours + 'h ' + minutes + 'm';
            } else {
                el.textContent = 'Expires in ' + minutes + 'm';
            }
        }

        // Hidden tabs skip polling; the visibilitychange handler catches up when the tab returns
        function startAutoRefresh() {
            if (autoRefreshInterval) return;
            autoRefreshInterval = setInterval(() => {
                if (!document.hidden) loadChat();
            }, 10000);
        }

        function stopAutoRefresh() {
            if (autoRefreshInterval) {
                clearInterval(autoRefreshInterval);
                autoRefreshInterval = null;
            }
        }

        async function sendMessage() {
            const replyInput = $('reply-input');
            const sendBtn = $('send-btn');
            const plaintext = replyInput.value.trim();

            if (!plaintext) {
                toast('Type a message first');
                replyInput.focus();
                return;
            }

            sendBtn.disabled = true;

            try {
                const ciphertext = await encrypt(plaintext, encryptionKey);
                await api('/api/chat/' + chatId + '/message', 'POST', { token: userToken, sessionId, ciphertext });

                replyInput.value = '';
                autoGrow(replyInput);
                await loadChat();
            } catch (error) {
                showFailure('send message', error);
                // The typed text stays in place; an unread message that blocked the send appears above it
                await loadChat();
            } finally {
                sendBtn.disabled = false;
            }
        }

        // Custom sheets instead of confirm()/alert(), which in-app browsers block
        let focusBeforeSheet = null;

        function openSheet(id) {
            focusBeforeSheet = document.activeElement;
            document.querySelector('.app').inert = true;
            $(id).classList.add('show');
            // The last button is the safe choice: Cancel or OK
            [...$(id).querySelectorAll('button')].pop().focus();
        }

        function closeSheet(id) {
            $(id).classList.remove('show');
            document.querySelector('.app').inert = false;
            if (focusBeforeSheet) focusBeforeSheet.focus();
        }

        function destroyChat() {
            openSheet('modal-overlay');
        }

        function closeModal(event) {
            if (event && event.target !== event.currentTarget) return;
            closeSheet('modal-overlay');
        }

        function showAlert(message, title = 'Something went wrong', callback = null) {
            $('alert-title').textContent = title;
            $('alert-message').textContent = message;
            alertCallback = callback;
            openSheet('alert-overlay');
        }

        function closeAlert(event) {
            if (event && event.target !== event.currentTarget) return;
            closeSheet('alert-overlay');
            if (alertCallback) {
                alertCallback();
                alertCallback = null;
            }
        }

        function showFailure(action, error) {
            console.error('Error:', error);
            showAlert('Failed to ' + action + ': ' + error.message);
        }

        async function confirmDestroyChat() {
            closeModal();

            try {
                await api(chatUrl(), 'DELETE');

                stopAutoRefresh();
                clearSessionId(chatId);

                showAlert('The chat and its last message are gone for good.', 'Chat destroyed', () => {
                    window.location.href = '/chat';
                });
            } catch (error) {
                showFailure('destroy chat', error);
            }
        }

        function showMode(id) {
            $('tabs').classList.add('hidden');
            document.querySelectorAll('main > .view').forEach(view => view.classList.toggle('hidden', view.id !== id));
        }

        function showError(message) {
            stopAutoRefresh();
            showMode('error-mode');
            $('error-message').textContent = message;
        }

        function submitOnModEnter(inputId, action) {
            $(inputId).addEventListener('keydown', event => {
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                    event.preventDefault();
                    action();
                }
            });
        }

        // Initialize
        (function init() {
            const path = location.pathname;
            const hash = location.hash.substring(1);

            if (navigator.share) document.body.classList.add('can-share');

            $('note-input').addEventListener('input', event => {
                $('note-count').textContent = event.target.value.length.toLocaleString();
            });
            $('reply-input').addEventListener('input', event => autoGrow(event.target));
            submitOnModEnter('note-input', createNote);
            submitOnModEnter('chat-initial-message', createChat);
            submitOnModEnter('reply-input', sendMessage);

            document.addEventListener('keydown', event => {
                if (event.key !== 'Escape') return;
                if ($('modal-overlay').classList.contains('show')) closeModal();
                if ($('alert-overlay').classList.contains('show')) closeAlert();
            });

            document.addEventListener('visibilitychange', () => {
                if (!document.hidden && autoRefreshInterval) loadChat();
            });

            if (path.startsWith('/view/')) {
                setMode('note');
                showMode('note-view-mode');
            } else if (path === '/chat' || path === '/chat/new') {
                switchTab('chat');
            } else if (path.startsWith('/chat/')) {
                setMode('chat');
                showMode('chat-session-mode');

                chatId = path.split('/chat/')[1];
                const parts = hash.split(':');
                if (!hash) {
                    showError('This chat link is incomplete. The key after the # sign is missing.');
                } else if (parts.length !== 2) {
                    showError('This chat link is not valid.');
                } else {
                    userToken = parts[1];
                    sessionId = getOrCreateSessionId(chatId);
                    importKey(parts[0]).then(key => {
                        encryptionKey = key;
                        loadChat();
                        startAutoRefresh();
                    }, () => showError('This chat link is not valid.'));
                }
            } else {
                switchTab('note');
            }
        })();
    </script>
    <!-- Cloudflare Web Analytics --><script defer src='https://static.cloudflareinsights.com/beacon.min.js' data-cf-beacon='{"token": "{{CF_ANALYTICS_TOKEN}}"}'></script><!-- End Cloudflare Web Analytics -->
</body>
</html>`;
