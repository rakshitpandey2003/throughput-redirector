const { createDb } = require('../src/db')

const db = createDb()
const insert = db.prepare(
  'INSERT OR REPLACE INTO redirects (code, target_url, created_at) VALUES (?, ?, CURRENT_TIMESTAMP)'
)
const seed = db.transaction((rows) => rows.forEach(([code, url]) => insert.run(code, url)))

seed([
  ['gh', 'https://github.com'],
  ['al', 'https://anthropic.com'],
  ['nx', 'https://nodejs.org'],
])

console.log('seeded 3 redirects')
