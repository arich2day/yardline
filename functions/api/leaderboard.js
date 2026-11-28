// Daily Drive leaderboards backed by Cloudflare D1 (daily_scores).
// GET  /api/leaderboard?date=YYYY-MM-DD&mode=standard&room=&player_id=
// POST /api/leaderboard  (upserts one entry per player per UTC day per board)
//
// Ranking: touchdowns DESC, plays_to_td ASC (NULLs last),
// elapsed_sec ASC, total_yards DESC.

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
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

export async function onRequestGet(context) {
  const { request, env } = context;
  if (!env.DB) return json({ error: 'Leaderboard database is not configured.' }, 503);
  const url = new URL(request.url);
  const date = url.searchParams.get('date') || todayUtc();
  const mode = url.searchParams.get('mode') || 'standard';
  const room = (url.searchParams.get('room') || '').trim().slice(0, 32);
  const playerId = url.searchParams.get('player_id') || '';

  if (!isDate(date)) return json({ error: 'date must be YYYY-MM-DD.' }, 400);
  if (mode !== 'standard' && mode !== 'peewee') return json({ error: 'mode must be standard or peewee.' }, 400);

  const rows = await env.DB.prepare(
    `SELECT player_id, player_name, touchdowns, plays_to_td, elapsed_sec, total_yards, streak, created_at
     FROM daily_scores
     WHERE utc_date = ? AND mode = ? AND room_code = ?
     ORDER BY ${rankSql()}`,
  )
    .bind(date, mode, room)
    .all();

  const all = (rows.results || []).map((r, i) => ({ rank: i + 1, ...r }));
  const entries = all.slice(0, 50);
  let callerRank = null;
  let callerEntry = null;
  if (playerId) {
    const found = all.find((e) => e.player_id === playerId);
    if (found) {
      callerRank = found.rank;
      callerEntry = found;
    }
  }

  return json({ date, mode, room, entries, caller_rank: callerRank, caller_entry: callerEntry });
}

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env.DB) return json({ error: 'Leaderboard database is not configured.' }, 503);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body.' }, 400);
  }

  const utcDate = typeof body.utc_date === 'string' ? body.utc_date : todayUtc();
  const mode = body.mode || 'standard';
  const difficulty = typeof body.difficulty === 'string' ? body.difficulty : 'starter';
  const roomCode = typeof body.room_code === 'string' ? body.room_code.trim().slice(0, 32) : '';
  const playerId = typeof body.player_id === 'string' ? body.player_id.trim().slice(0, 64) : '';
  const playerName = typeof body.player_name === 'string' ? body.player_name.trim().slice(0, 20) || 'Guest' : 'Guest';
  const touchdowns = Number(body.touchdowns);
  const playsToTd = body.plays_to_td === null || body.plays_to_td === undefined ? null : Number(body.plays_to_td);
  const elapsedSec = Number(body.elapsed_sec);
  const totalYards = Number(body.total_yards);
  const streak = Number(body.streak ?? 0);

  if (!isDate(utcDate)) return json({ error: 'utc_date must be YYYY-MM-DD.' }, 400);
  if (mode !== 'standard' && mode !== 'peewee') return json({ error: 'mode must be standard or peewee.' }, 400);
  if (!playerId) return json({ error: 'player_id is required.' }, 400);
  if (!Number.isInteger(touchdowns) || touchdowns < 0 || touchdowns > 12) {
    return json({ error: 'touchdowns must be 0 to 12.' }, 400);
  }
  if (playsToTd !== null && (!Number.isInteger(playsToTd) || playsToTd < 1 || playsToTd > 7)) {
    return json({ error: 'plays_to_td must be null or 1 to 7.' }, 400);
  }
  if (!Number.isInteger(elapsedSec) || elapsedSec < 0 || elapsedSec > 3600) {
    return json({ error: 'elapsed_sec must be 0 to 3600.' }, 400);
  }
  if (!Number.isInteger(totalYards) || totalYards < 0 || totalYards > 1188) {
    return json({ error: 'total_yards must be 0 to 1188.' }, 400);
  }
  if (!Number.isInteger(streak) || streak < 0) return json({ error: 'streak must be 0 or more.' }, 400);
  if (touchdowns === 0 && playsToTd !== null) {
    return json({ error: 'plays_to_td must be null when touchdowns is 0.' }, 400);
  }
  if (touchdowns > 0 && playsToTd === null) {
    return json({ error: 'plays_to_td is required when touchdowns is more than 0.' }, 400);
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

  return json({ ok: true, utc_date: utcDate, mode, room_code: roomCode });
}

export async function onRequest(context) {
  if (context.request.method === 'GET') return onRequestGet(context);
  if (context.request.method === 'POST') return onRequestPost(context);
  return json({ error: 'Method not allowed.' }, 405);
}
