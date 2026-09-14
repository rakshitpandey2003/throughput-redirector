const fs = require('node:fs')
const path = require('node:path')
const Database = require('better-sqlite3')

function createDb(dbPath = process.env.DB_PATH || './data/redirects.db') {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new Database(dbPath)
  db.pragma('journal_mode = WAL')
  db.exec(`
    CREATE TABLE IF NOT EXISTS redirects (
      code TEXT PRIMARY KEY,
      target_url TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `)
  migrate(db)
  ensureBenchmarkTarget(db)
  return db
}

// Fixed redirect target for /api/run-benchmark so the live demo doesn't
// depend on `make seed` having been run against this database.
function ensureBenchmarkTarget(db) {
  db.prepare(
    "INSERT OR IGNORE INTO redirects (code, target_url, created_at) VALUES ('bench', 'https://example.com', CURRENT_TIMESTAMP)"
  ).run()
}

function migrate(db) {
  const columns = db.prepare('PRAGMA table_info(redirects)').all()
  const hasCreatedAt = columns.some((col) => col.name === 'created_at')
  if (hasCreatedAt) return

  // SQLite forbids a non-constant default (e.g. CURRENT_TIMESTAMP) in ALTER TABLE ADD COLUMN,
  // so add it with a constant default and backfill existing rows separately.
  db.exec("ALTER TABLE redirects ADD COLUMN created_at TEXT NOT NULL DEFAULT ''")
  db.exec("UPDATE redirects SET created_at = CURRENT_TIMESTAMP WHERE created_at = ''")
}

module.exports = { createDb }
