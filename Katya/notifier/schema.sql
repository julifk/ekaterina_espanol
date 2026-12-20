-- Run once:  npx wrangler d1 execute curso-actividad --remote --file=schema.sql

CREATE TABLE IF NOT EXISTS events (
  id    INTEGER PRIMARY KEY AUTOINCREMENT,
  bid   TEXT    NOT NULL,   -- batch id sent by the browser
  idx   INTEGER NOT NULL,   -- position inside the batch
  sid   TEXT    NOT NULL,   -- anonymous student id (stored in the student's browser)
  name  TEXT,               -- optional first name typed in the consent banner
  ts    INTEGER NOT NULL,   -- milliseconds since epoch
  day   TEXT    NOT NULL,   -- YYYY-MM-DD in Madrid time
  page  TEXT,
  type  TEXT    NOT NULL,   -- visit | time | section | nav | answer | jserror
  data  TEXT,               -- JSON
  UNIQUE (bid, idx)         -- a resent batch is ignored
);

CREATE INDEX IF NOT EXISTS events_day ON events (day, sid, ts);

CREATE TABLE IF NOT EXISTS digests (
  day     TEXT PRIMARY KEY, -- Madrid date on which a summary was sent
  sent_at INTEGER
);
