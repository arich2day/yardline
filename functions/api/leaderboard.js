// Daily Drive leaderboards backed by Cloudflare D1 (daily_scores).
// GET  /api/leaderboard?date=YYYY-MM-DD&mode=standard&room=
// POST /api/leaderboard  (upserts one entry per authenticated player cookie per UTC day per board)
//
// Ranking: touchdowns DESC, plays_to_td ASC (NULLs last),
// elapsed_sec ASC, total_yards DESC.

const DIFFICULTIES = new Set(['rookie', 'starter', 'probowl', 'allpro', 'hof']);
const COOKIE_NAME = 'yl_pid';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extraHeaders },
  });
}

function isDate(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function rankSql() {
  return `touchdowns DESC, plays_to_td IS NULL, plays_to_td ASC, elapsed_sec ASC, total_yards DESC`;
}

function sanitizeDisplayText(value, maxLen) {
  return String(value || '')
    .replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069\u200E\u200F]/g, '')
    .trim()
    .slice(0, maxLen);
}

function isSameOriginRequest(request) {
  const secFetchSite = request.headers.get('Sec-Fetch-Site');
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return false;
  }
  const origin = request.headers.get('Origin');
  if (origin) {
    try {
      const reqUrl = new URL(request.url);
      if (origin !== reqUrl.origin) return false;
    } catch {
      return false;
    }
  }
  return true;
}

// Lightweight per-isolate write guard. Pair with a Cloudflare WAF Rate
// Limiting rule on /api/* for distributed protection.
const postHits = new Map();
function postRateLimited(ip) {
  const now = Date.now();
  const windowMs = 60 * 1000;
  const limit = 20;
  const list = (postHits.get(ip) || []).filter((t) => now - t < windowMs);
  if (list.length >= limit) return true;
  list.push(now);
  postHits.set(ip, list);
  if (postHits.size > 1000) {
    for (const [k, v] of postHits) {
      if (v.length === 0 || now - v[v.length - 1] > windowMs) postHits.delete(k);
    }
  }
  return false;
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

async function hmacHex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

// Set SESSION_SECRET as a Cloudflare Pages secret (`wrangler pages secret put SESSION_SECRET`).
// Falls back to a namespaced derivation of GEMINI_API_KEY if SESSION_SECRET is not yet set.
function getSigningSecret(env) {
  if (env.SESSION_SECRET) return String(env.SESSION_SECRET);
  if (env.GEMINI_API_KEY) return `yardline-session:${env.GEMINI_API_KEY}`;
  return null;
}

async function resolvePlayerSession(request, env, mintIfMissing = false) {
  const secret = getSigningSecret(env);
  const cookies = parseCookies(request.headers.get('Cookie'));
  const rawToken = cookies[COOKIE_NAME];

  if (rawToken && secret) {
    const dot = rawToken.indexOf('.');
    if (dot > 0) {
      const pid = rawToken.slice(0, dot);
      const sig = rawToken.slice(dot + 1);
      if (UUID_RE.test(pid) && /^[0-9a-f]{64}$/.test(sig)) {
        const expected = await hmacHex(secret, pid);
        if (timingSafeEqual(sig, expected)) {
          return { playerId: pid, setCookieHeader: null };
        }
      }
    }
  }

  if (!mintIfMissing || !secret) {
    return { playerId: null, setCookieHeader: null };
  }

  const newPid = crypto.randomUUID();
  const sig = await hmacHex(secret, newPid);
  const isHttps = new URL(request.url).protocol === 'https:';
  const cookieAttrs = [
    `${COOKIE_NAME}=${newPid}.${sig}`,
    'Path=/api/leaderboard',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=31536000',
  ];
  if (isHttps) cookieAttrs.push('Secure');
  return { playerId: newPid, setCookieHeader: cookieAttrs.join('; ') };
}

function toPublicEntry(row, rank, callerPlayerId) {
  return {
    rank,
    player_name: row.player_name,
    touchdowns: row.touchdowns,
    plays_to_td: row.plays_to_td,
    elapsed_sec: row.elapsed_sec,
    total_yards: row.total_yards,
    streak: row.streak,
    created_at: row.created_at,
    is_caller: Boolean(callerPlayerId && row.player_id === callerPlayerId),
  };
}

export async function onRequestGet(context) {
  const { request, env } = context;
  if (!env.DB) return json({ error: 'Leaderboard database is not configured.' }, 503);
  const url = new URL(request.url);
  const date = url.searchParams.get('date') || todayUtc();
  const mode = url.searchParams.get('mode') || 'standard';
  const room = sanitizeDisplayText(url.searchParams.get('room') || '', 32);

  if (!isDate(date)) return json({ error: 'date must be YYYY-MM-DD.' }, 400);
  if (mode !== 'standard' && mode !== 'peewee') return json({ error: 'mode must be standard or peewee.' }, 400);

  const { playerId: callerPlayerId } = await resolvePlayerSession(request, env, false);

  // Bounded query: only fetch top 50 rows instead of loading the entire board into memory.
  const rows = await env.DB.prepare(
    `SELECT player_id, player_name, touchdowns, plays_to_td, elapsed_sec, total_yards, streak, created_at
     FROM daily_scores
     WHERE utc_date = ? AND mode = ? AND room_code = ?
     ORDER BY ${rankSql()}
     LIMIT 50`,
  )
    .bind(date, mode, room)
    .all();

  const rawEntries = rows.results || [];
  const entries = rawEntries.map((r, i) => toPublicEntry(r, i + 1, callerPlayerId));

  let callerRank = null;
  let callerEntry = null;
  if (callerPlayerId) {
    const inTop = entries.find((e) => e.is_caller);
    if (inTop) {
      callerRank = inTop.rank;
      callerEntry = inTop;
    } else {
      const mine = await env.DB.prepare(
        `SELECT player_id, player_name, touchdowns, plays_to_td, elapsed_sec, total_yards, streak, created_at
         FROM daily_scores
         WHERE utc_date = ? AND mode = ? AND room_code = ? AND player_id = ?
         LIMIT 1`,
      )
        .bind(date, mode, room, callerPlayerId)
        .first();

      if (mine) {
        const better = await env.DB.prepare(
          `SELECT COUNT(*) AS ahead
           FROM daily_scores
           WHERE utc_date = ? AND mode = ? AND room_code = ?
             AND (
               touchdowns > ?
               OR (touchdowns = ? AND (
                 (plays_to_td IS NOT NULL AND ? IS NULL)
                 OR (plays_to_td IS NOT NULL AND ? IS NOT NULL AND plays_to_td < ?)
                 OR (
                   ((plays_to_td IS NULL AND ? IS NULL) OR plays_to_td = ?)
                   AND (
                     elapsed_sec < ?
                     OR (elapsed_sec = ? AND total_yards > ?)
                   )
                 )
               ))
             )`,
        )
          .bind(
            date,
            mode,
            room,
            mine.touchdowns,
            mine.touchdowns,
            mine.plays_to_td,
            mine.plays_to_td,
            mine.plays_to_td,
            mine.plays_to_td,
            mine.plays_to_td,
            mine.elapsed_sec,
            mine.elapsed_sec,
            mine.total_yards,
          )
          .first();

        callerRank = Number(better?.ahead || 0) + 1;
        callerEntry = toPublicEntry(mine, callerRank, callerPlayerId);
      }
    }
  }

  return json({ date, mode, room, entries, caller_rank: callerRank, caller_entry: callerEntry });
}

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env.DB) return json({ error: 'Leaderboard database is not configured.' }, 503);

  if (!isSameOriginRequest(request)) {
    return json({ error: 'Cross-origin requests are not allowed.' }, 403);
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (postRateLimited(ip)) {
    return json({ error: 'Rate limited. Try again in a minute.' }, 429);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body.' }, 400);
  }

  const today = todayUtc();
  const utcDate = typeof body.utc_date === 'string' ? body.utc_date : today;
  const mode = body.mode || 'standard';
  const difficulty = typeof body.difficulty === 'string' ? body.difficulty : 'starter';
  const roomCode = sanitizeDisplayText(body.room_code || '', 32);
  const playerName = sanitizeDisplayText(body.player_name || '', 20) || 'Guest';
  const touchdowns = Number(body.touchdowns);
  const playsToTd = body.plays_to_td === null || body.plays_to_td === undefined ? null : Number(body.plays_to_td);
  const elapsedSec = Number(body.elapsed_sec);
  const totalYards = Math.round(Number(body.total_yards));
  const streak = Number(body.streak ?? 0);

  if (!isDate(utcDate) || utcDate !== today) {
    return json({ error: 'Scores can only be submitted for today (UTC).' }, 400);
  }
  if (mode !== 'standard' && mode !== 'peewee') return json({ error: 'mode must be standard or peewee.' }, 400);
  if (!DIFFICULTIES.has(difficulty)) return json({ error: 'Unknown difficulty.' }, 400);
  if (!Number.isInteger(touchdowns) || touchdowns < 0 || touchdowns > 12) {
    return json({ error: 'touchdowns must be 0 to 12.' }, 400);
  }
  if (playsToTd !== null && (!Number.isInteger(playsToTd) || playsToTd < 1 || playsToTd > 7)) {
    return json({ error: 'plays_to_td must be null or 1 to 7.' }, 400);
  }
  if (!Number.isInteger(elapsedSec) || elapsedSec < 0 || elapsedSec > 3600) {
    return json({ error: 'elapsed_sec must be 0 to 3600.' }, 400);
  }
  if (!Number.isInteger(totalYards) || totalYards < 0 || totalYards > 1320) {
    return json({ error: 'total_yards must be 0 to 1320.' }, 400);
  }
  if (!Number.isInteger(streak) || streak < 0 || streak > 10000) {
    return json({ error: 'streak must be 0 to 10000.' }, 400);
  }
  if (touchdowns === 0 && playsToTd !== null) {
    return json({ error: 'plays_to_td must be null when touchdowns is 0.' }, 400);
  }
  if (touchdowns > 0 && playsToTd === null) {
    return json({ error: 'plays_to_td is required when touchdowns is more than 0.' }, 400);
  }

  // Player identity is bound strictly to a server-signed HttpOnly cookie so
  // callers cannot impersonate or overwrite another player's leaderboard row.
  const { playerId, setCookieHeader } = await resolvePlayerSession(request, env, true);
  if (!playerId) {
    return json({ error: 'Leaderboard session signing is not configured on the server.' }, 503);
  }

  await env.DB.prepare(
    `INSERT INTO daily_scores
       (utc_date, mode, difficulty, room_code, player_id, player_name, touchdowns, plays_to_td, elapsed_sec, total_yards, streak)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (utc_date, mode, room_code, player_id) DO UPDATE SET
       difficulty = excluded.difficulty,
       player_name = excluded.player_name,
       touchdowns = excluded.touchdowns,
       plays_to_td = excluded.plays_to_td,
       elapsed_sec = excluded.elapsed_sec,
       total_yards = excluded.total_yards,
       streak = excluded.streak,
       created_at = datetime('now')`,
  )
    .bind(utcDate, mode, difficulty, roomCode, playerId, playerName, touchdowns, playsToTd, elapsedSec, totalYards, streak)
    .run();

  const extraHeaders = setCookieHeader ? { 'Set-Cookie': setCookieHeader } : {};
  return json({ ok: true, utc_date: utcDate, mode, room_code: roomCode }, 200, extraHeaders);
}

export async function onRequest(context) {
  if (context.request.method === 'GET') return onRequestGet(context);
  if (context.request.method === 'POST') return onRequestPost(context);
  return json({ error: 'Method not allowed.' }, 405);
}
