-- Moop walk tracker database (Cloudflare D1 / SQLite).
-- All times are milliseconds since 1970 (UTC). Distances are metres.

-- Everyone who has ever walked. A person with a token can send GPS points
-- from their own phone (Overland app); people without one are just names.
CREATE TABLE IF NOT EXISTS people (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  token       TEXT UNIQUE,                 -- secret used by their phone to send points
  is_owner    INTEGER NOT NULL DEFAULT 0,  -- 1 = the walk leader; their track is "the walk"
  created_at  INTEGER NOT NULL
);

-- One row per walk: a discrete journey with a beginning and an end.
CREATE TABLE IF NOT EXISTS walks (
  id          INTEGER PRIMARY KEY,
  slug        TEXT NOT NULL UNIQUE,        -- random public id used in links
  title       TEXT NOT NULL,
  notes       TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('planned', 'active', 'ended')),
  visibility  TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'unlisted', 'private')),
  started_at  INTEGER,
  ended_at    INTEGER,
  start_lat   REAL, start_lon REAL,
  end_lat     REAL, end_lon   REAL,
  distance_m  REAL NOT NULL DEFAULT 0,     -- leader's distance, GPS noise filtered
  moving_s    INTEGER NOT NULL DEFAULT 0,  -- time spent moving (long pauses excluded)
  last_lat    REAL, last_lon REAL, last_ts INTEGER,  -- last accepted leader point (for live stats)
  metrics     TEXT NOT NULL DEFAULT '{}',  -- your own numbers, e.g. {"people met": 14}
  places      TEXT,                        -- [{city, state, country}] in walking order; NULL = not looked up yet
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

-- Small settings: 'reminder' = {topic, shortcut}, 'still' = {walk, ts, count} while not moving,
-- 'publish' = {walk}: the walk (its slug) to make public when it ends.
CREATE TABLE IF NOT EXISTS settings (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

-- Raw GPS points, per walk and per person.
CREATE TABLE IF NOT EXISTS points (
  id         INTEGER PRIMARY KEY,
  walk_id    INTEGER NOT NULL REFERENCES walks(id) ON DELETE CASCADE,
  person_id  INTEGER NOT NULL REFERENCES people(id),
  ts         INTEGER NOT NULL,
  lat        REAL NOT NULL,
  lon        REAL NOT NULL,
  alt        REAL,
  acc        REAL,                          -- horizontal accuracy in metres
  speed      REAL,
  UNIQUE (walk_id, person_id, ts)
);
CREATE INDEX IF NOT EXISTS points_walk_ts ON points (walk_id, ts);

-- Things that happened along the way.
CREATE TABLE IF NOT EXISTS events (
  id          INTEGER PRIMARY KEY,
  walk_id     INTEGER NOT NULL REFERENCES walks(id) ON DELETE CASCADE,
  ts          INTEGER NOT NULL,
  lat         REAL, lon REAL,
  kind        TEXT NOT NULL DEFAULT 'note',
  title       TEXT NOT NULL,
  notes       TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_walk ON events (walk_id, ts);

-- Who walked when and where. One row per stint: someone who leaves and
-- rejoins later gets a second row.
CREATE TABLE IF NOT EXISTS participants (
  id          INTEGER PRIMARY KEY,
  walk_id     INTEGER NOT NULL REFERENCES walks(id) ON DELETE CASCADE,
  person_id   INTEGER NOT NULL REFERENCES people(id),
  joined_at   INTEGER NOT NULL,
  joined_lat  REAL, joined_lon REAL,
  left_at     INTEGER,
  left_lat    REAL, left_lon REAL,
  notes       TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS participants_walk ON participants (walk_id, joined_at);
