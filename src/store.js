import { DatabaseSync } from 'node:sqlite';

export function openStore(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 3000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS agent_configs (
      fingerprint TEXT PRIMARY KEY, agent_id TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS meetings (
      id TEXT PRIMARY KEY, callback_token TEXT NOT NULL, bot_id TEXT UNIQUE,
      link TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL,
      live_at INTEGER, next_poll INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS incidents (
      code TEXT PRIMARY KEY, meeting_id TEXT NOT NULL REFERENCES meetings(id),
      incident_key TEXT NOT NULL, trigger TEXT NOT NULL, route TEXT NOT NULL, mode TEXT NOT NULL,
      reason TEXT NOT NULL, brief TEXT NOT NULL, question TEXT,
      state TEXT NOT NULL, deadline INTEGER NOT NULL, resolution TEXT, answer TEXT,
      delivery TEXT NOT NULL DEFAULT 'queued', provider_id TEXT, created_at INTEGER NOT NULL,
      UNIQUE(meeting_id, incident_key)
    );

    CREATE UNIQUE INDEX IF NOT EXISTS one_open_incident
      ON incidents(meeting_id) WHERE state IN ('pending', 'accepted');

    CREATE TABLE IF NOT EXISTS incident_aliases (
      meeting_id TEXT NOT NULL REFERENCES meetings(id), incident_key TEXT NOT NULL,
      code TEXT NOT NULL REFERENCES incidents(code), PRIMARY KEY (meeting_id, incident_key)
    );

    CREATE TABLE IF NOT EXISTS outbox (
      id INTEGER PRIMARY KEY, meeting_id TEXT NOT NULL REFERENCES meetings(id),
      kind TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
      due INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS outbox_due ON outbox(status, due, id);

    CREATE TABLE IF NOT EXISTS incident_deliveries (
      code TEXT NOT NULL REFERENCES incidents(code), route TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued', provider_id TEXT, binding TEXT, wait_ms INTEGER, PRIMARY KEY (code, route)
    );
    CREATE TABLE IF NOT EXISTS incident_events (
      id INTEGER PRIMARY KEY, code TEXT NOT NULL REFERENCES incidents(code), at INTEGER NOT NULL,
      kind TEXT NOT NULL, route TEXT, source TEXT, detail TEXT
    );
    CREATE INDEX IF NOT EXISTS incident_events_timeline ON incident_events(code, id);
    CREATE INDEX IF NOT EXISTS delivery_provider_id ON incident_deliveries(provider_id);
    INSERT OR IGNORE INTO incident_deliveries (code, route, status, provider_id)
      SELECT code, route, delivery, provider_id FROM incidents;

    UPDATE outbox SET status = 'unknown' WHERE status = 'sending' AND kind != 'leave';
    UPDATE outbox SET status = 'queued' WHERE status = 'sending' AND kind = 'leave';
    UPDATE incidents SET delivery = 'unknown' WHERE delivery = 'sending';
    UPDATE incident_deliveries SET status = 'unknown' WHERE status = 'sending';
  `);
  const columns = new Set(db.prepare('PRAGMA table_info(incident_deliveries)').all().map(column => column.name));
  if (!columns.has('binding')) {
    db.exec('ALTER TABLE incident_deliveries ADD COLUMN binding TEXT');
  }
  if (!columns.has('wait_ms')) {
    db.exec('ALTER TABLE incident_deliveries ADD COLUMN wait_ms INTEGER');
  }
  return {
    get: (query, ...args) => db.prepare(query).get(...args),
    all: (query, ...args) => db.prepare(query).all(...args),
    run: (query, ...args) => db.prepare(query).run(...args),
    atomic(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    close: () => db.close(),
  };
}
