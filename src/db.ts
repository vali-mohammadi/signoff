import { DatabaseSync } from 'node:sqlite';

export type Db = DatabaseSync;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS documents (
  id            TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  live_version  INTEGER NOT NULL,
  created_by    TEXT NOT NULL,
  created_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS versions (
  document_id   TEXT NOT NULL REFERENCES documents(id),
  version       INTEGER NOT NULL,
  content       TEXT NOT NULL,
  proposal_id   INTEGER REFERENCES proposals(id),
  published_by  TEXT NOT NULL,
  published_at  TEXT NOT NULL,
  PRIMARY KEY (document_id, version)
);
CREATE TABLE IF NOT EXISTS proposals (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id     TEXT NOT NULL REFERENCES documents(id),
  base_version    INTEGER NOT NULL,
  content         TEXT NOT NULL,
  note            TEXT NOT NULL,
  author          TEXT NOT NULL,
  author_role     TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'stale')),
  result_version  INTEGER,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS proposals_by_status ON proposals(status, id);
CREATE TABLE IF NOT EXISTS approvals (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  proposal_id    INTEGER NOT NULL UNIQUE REFERENCES proposals(id),
  reviewer       TEXT NOT NULL,
  reviewer_role  TEXT NOT NULL,
  decision       TEXT NOT NULL CHECK (decision IN ('approve', 'reject')),
  comment        TEXT NOT NULL,
  decided_at     TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  at           TEXT NOT NULL,
  actor        TEXT NOT NULL,
  role         TEXT NOT NULL,
  action       TEXT NOT NULL,
  document_id  TEXT,
  proposal_id  INTEGER,
  outcome      TEXT NOT NULL,
  detail       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id          TEXT PRIMARY KEY,
  type        TEXT NOT NULL,
  payload     TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS deliveries (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id         TEXT NOT NULL REFERENCES events(id),
  url              TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'failed')),
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  INTEGER NOT NULL,
  lease_until      INTEGER NOT NULL DEFAULT 0,
  last_error       TEXT,
  delivered_at     TEXT
);
CREATE INDEX IF NOT EXISTS deliveries_due ON deliveries(status, next_attempt_at);
`;

/** Open (and create if needed) a signoff database. Use ':memory:' in tests. */
export function openDb(path: string): Db {
  const db = new DatabaseSync(path);
  // busy_timeout first: several server processes may open a new file at the
  // same moment, and each must wait for the lock instead of failing at once.
  db.exec('PRAGMA busy_timeout = 10000');
  // WAL lets those processes share one file, with readers not blocking the writer.
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec('BEGIN IMMEDIATE');
  db.exec(SCHEMA);
  db.exec('COMMIT');
  return db;
}
