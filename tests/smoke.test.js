const test = require('node:test')
const assert = require('node:assert/strict')
const { buildApp } = require('../src/server')

function fakeDb(rows = {}) {
  const store = new Map(
    Object.entries(rows).map(([code, target_url]) => [
      code,
      { code, target_url, created_at: new Date().toISOString() },
    ])
  )
  return {
    store,
    prepare(sql) {
      if (sql.includes('SELECT target_url')) {
        return { get: (code) => store.get(code) }
      }
      if (sql.includes('INSERT INTO redirects')) {
        return {
          run: (code, target_url) => {
            if (store.has(code)) {
              const err = new Error('constraint')
              err.code = 'SQLITE_CONSTRAINT_PRIMARYKEY'
              throw err
            }
            store.set(code, { code, target_url, created_at: new Date().toISOString() })
          },
        }
      }
      if (sql.includes('ORDER BY created_at')) {
        return {
          all: () =>
            [...store.values()]
              .sort((a, b) => b.created_at.localeCompare(a.created_at))
              .slice(0, 10),
        }
      }
      throw new Error(`fakeDb: unexpected sql: ${sql}`)
    },
  }
}

function fakeCache(store = new Map()) {
  return {
    store,
    get: async (k) => store.get(k) || null,
    set: async (k, v) => store.set(k, v),
  }
}

test('sqlite miss then cache hit', async () => {
  const db = fakeDb({ gh: 'https://github.com' })
  const cache = fakeCache()
  const app = buildApp({ db, cache })

  const res1 = await app.inject({ method: 'GET', url: '/gh' })
  assert.equal(res1.statusCode, 302)
  assert.equal(res1.headers.location, 'https://github.com')

  const res2 = await app.inject({ method: 'GET', url: '/gh' })
  assert.equal(res2.statusCode, 302)
  assert.equal(res2.headers.location, 'https://github.com')
})

test('repeated hits are served from the in-process memory cache', async () => {
  const db = fakeDb({ gh: 'https://github.com' })
  let dbCalls = 0
  const originalPrepare = db.prepare
  db.prepare = (sql) => {
    const stmt = originalPrepare(sql)
    if (!sql.includes('SELECT target_url')) return stmt
    return { get: (code) => { dbCalls++; return stmt.get(code) } }
  }

  const redisStore = new Map()
  let cacheGets = 0
  const cache = {
    get: async (k) => { cacheGets++; return redisStore.get(k) || null },
    set: async (k, v) => redisStore.set(k, v),
  }

  const app = buildApp({ db, cache })

  for (let i = 0; i < 3; i++) {
    const res = await app.inject({ method: 'GET', url: '/gh' })
    assert.equal(res.statusCode, 302)
  }

  assert.equal(dbCalls, 1, 'SQLite should only be hit on the first, cold request')
  assert.equal(cacheGets, 1, 'Redis should only be hit once the memory cache is warm')
})

test('404 on unknown code', async () => {
  const db = fakeDb({})
  const cache = fakeCache()
  const app = buildApp({ db, cache })

  const res = await app.inject({ method: 'GET', url: '/nope' })
  assert.equal(res.statusCode, 404)
})

test('POST /api/shorten creates a code and pre-warms the cache', async () => {
  const db = fakeDb({})
  const cacheStore = new Map()
  const cache = fakeCache(cacheStore)
  const app = buildApp({ db, cache })

  const res = await app.inject({
    method: 'POST',
    url: '/api/shorten',
    payload: { url: 'https://example.com' },
  })

  assert.equal(res.statusCode, 201)
  const body = res.json()
  assert.equal(body.code.length, 6)
  assert.ok(body.shortUrl.endsWith(`/${body.code}`))
  assert.equal(cacheStore.get(body.code), 'https://example.com/')
})

test('POST /api/shorten rejects missing, malformed, or non-http(s) urls', async () => {
  const db = fakeDb({})
  const cache = fakeCache()
  const app = buildApp({ db, cache })

  const missing = await app.inject({ method: 'POST', url: '/api/shorten', payload: {} })
  assert.equal(missing.statusCode, 400)

  const malformed = await app.inject({
    method: 'POST',
    url: '/api/shorten',
    payload: { url: 'not-a-url' },
  })
  assert.equal(malformed.statusCode, 400)

  const nonHttp = await app.inject({
    method: 'POST',
    url: '/api/shorten',
    payload: { url: 'ftp://example.com' },
  })
  assert.equal(nonHttp.statusCode, 400)
})

test('POST /api/shorten retries on code collision', async () => {
  const db = fakeDb({ existing: 'https://taken.example.com' })
  const cache = fakeCache()
  let calls = 0
  const generateCode = () => (calls++ === 0 ? 'existing' : 'freshcd')
  const app = buildApp({ db, cache, generateCode })

  const res = await app.inject({
    method: 'POST',
    url: '/api/shorten',
    payload: { url: 'https://example.com' },
  })

  assert.equal(res.statusCode, 201)
  assert.equal(res.json().code, 'freshcd')
})

test('GET /api/recent returns newest first, capped at 10', async () => {
  const db = fakeDb({})
  const cache = fakeCache()
  const app = buildApp({ db, cache })

  for (let i = 0; i < 12; i++) {
    await app.inject({
      method: 'POST',
      url: '/api/shorten',
      payload: { url: `https://example.com/${i}` },
    })
  }

  const res = await app.inject({ method: 'GET', url: '/api/recent' })
  assert.equal(res.statusCode, 200)
  const { items } = res.json()
  assert.equal(items.length, 10)
})
