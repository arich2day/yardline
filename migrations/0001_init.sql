-- YARDLINE Daily Drive leaderboards.
-- One official entry per player per UTC day per board.
-- room_code is '' for the Global board, never NULL, so the unique
-- constraint works in SQLite (NULLs are treated as distinct).

CREATE TABLE IF NOT EXISTS daily_scores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  utc_date TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('standard', 'peewee')),
  difficulty TEXT NOT NULL CHECK (difficulty IN ('rookie', 'starter', 'probowl', 'allpro', 'hof')),
  room_code TEXT NOT NULL DEFAULT '',
  player_id TEXT NOT NULL,
  player_name TEXT NOT NULL,
  touchdowns INTEGER NOT NULL DEFAULT 0 CHECK (touchdowns BETWEEN 0 AND 12),
  plays_to_td INTEGER CHECK (plays_to_td IS NULL OR plays_to_td BETWEEN 1 AND 7),
  elapsed_sec INTEGER NOT NULL DEFAULT 0 CHECK (elapsed_sec BETWEEN 0 AND 3600),
  total_yards INTEGER NOT NULL DEFAULT 0 CHECK (total_yards BETWEEN 0 AND 1320),
  streak INTEGER NOT NULL DEFAULT 0 CHECK (streak BETWEEN 0 AND 10000),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (utc_date, mode, room_code, player_id)
);

CREATE INDEX IF NOT EXISTS idx_daily_scores_board
  ON daily_scores (utc_date, mode, room_code, touchdowns DESC, plays_to_td ASC, elapsed_sec ASC, total_yards DESC);
