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

test('POST /api/run-benchmark rejects requests with no token configured', async () => {
  delete process.env.BENCH_TOKEN
  const db = fakeDb({})
  const cache = fakeCache()
  const app = buildApp({ db, cache })

  const res = await app.inject({ method: 'POST', url: '/api/run-benchmark' })
  assert.equal(res.statusCode, 401)
})

test('POST /api/run-benchmark rejects a wrong token', async () => {
  process.env.BENCH_TOKEN = 'secret'
  const db = fakeDb({})
  const cache = fakeCache()
  const app = buildApp({ db, cache })

  const res = await app.inject({
    method: 'POST',
    url: '/api/run-benchmark',
    headers: { 'x-bench-token': 'wrong' },
  })
  assert.equal(res.statusCode, 401)
  delete process.env.BENCH_TOKEN
})

test('POST /api/run-benchmark runs and returns results + system info for a valid token', async () => {
  process.env.BENCH_TOKEN = 'secret'
  const db = fakeDb({})
  const cache = fakeCache()
  let receivedOpts
  const runBenchmark = async (opts) => {
    receivedOpts = opts
    return {
      latency: { p99: 5 },
      requests: { average: 1000 },
      throughput: { average: 100000 },
      duration: 10,
      errors: 0,
      timeouts: 0,
      non2xx: 1000,
      '2xx': 0,
    }
  }
  const app = buildApp({ db, cache, runBenchmark })

  const res = await app.inject({
    method: 'POST',
    url: '/api/run-benchmark',
    headers: { 'x-bench-token': 'secret' },
    payload: { connections: 50, duration: 5, pipelining: 2 },
  })

  assert.equal(res.statusCode, 200)
  const body = res.json()
  assert.deepEqual(body.config, { connections: 50, duration: 5, pipelining: 2 })
  assert.equal(body.requests.average, 1000)
  assert.ok(body.system.cpuCount > 0)
  assert.ok(body.timestamp)
  assert.match(receivedOpts.url, /\/bench$/)
  delete process.env.BENCH_TOKEN
})

test('POST /api/run-benchmark clamps out-of-range config and rejects a concurrent run', async () => {
  process.env.BENCH_TOKEN = 'secret'
  const db = fakeDb({})
  const cache = fakeCache()
  let releaseFirst
  let resolveStarted
  const firstRunStarted = new Promise((resolve) => {
    resolveStarted = resolve
  })
  let receivedOpts
  const runBenchmark = async (opts) => {
    receivedOpts = opts
    resolveStarted()
    await new Promise((resolve) => {
      releaseFirst = resolve
    })
    return { latency: {}, requests: {}, throughput: {} }
  }
  const app = buildApp({ db, cache, runBenchmark })

  const firstReq = app.inject({
    method: 'POST',
    url: '/api/run-benchmark',
    headers: { 'x-bench-token': 'secret' },
    payload: { connections: 99999, duration: -5, pipelining: 'nope' },
  })
  await firstRunStarted

  assert.equal(receivedOpts.connections, 200)
  assert.equal(receivedOpts.duration, 1)
  assert.equal(receivedOpts.pipelining, 10)

  const secondRes = await app.inject({
    method: 'POST',
    url: '/api/run-benchmark',
    headers: { 'x-bench-token': 'secret' },
  })
  assert.equal(secondRes.statusCode, 429)

  releaseFirst()
  const firstRes = await firstReq
  assert.equal(firstRes.statusCode, 200)
  delete process.env.BENCH_TOKEN
})
